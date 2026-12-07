import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { AuthError } from '@mieweb/deploy-contract';
import type { DeployContext, ProviderEnv } from '@mieweb/deploy-contract';
import { runProviderConformance } from '@mieweb/deploy-contract/testkit';
import { createProvider, type ProviderOptions } from '../src/index.ts';
import { writeCredential } from '../src/credentials.ts';
import { SshError, type SshTarget } from '../src/ssh.ts';
import { FakeManager } from './fake-manager.ts';
import { FakeShell } from './fake-shell.ts';

const TOKEN = 'test-token';

let fake: FakeManager;
let dir: string;
/** The app worktree deployed by the tests, and the fake container's /opt/app/src. */
let appRoot: string;
let remoteDir: string;
/** SSH sessions the provider opened, and SSH readiness waits. */
let sessions: { target: SshTarget; shell: FakeShell }[];
let connectError: Error | null;
/** Errors thrown by the next connect attempts, in order (then success). */
let connectFailures: Error[];
/** Applied to each new FakeShell (e.g. to script `stream` output). */
let setupShell: (s: FakeShell) => void;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'os-cloud-provider-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  fake = await new FakeManager().start();
  fake.addToken(TOKEN);
  appRoot = await mkdtemp(join(dir, 'app-'));
  remoteDir = await mkdtemp(join(dir, 'remote-'));
  await writeFile(join(appRoot, 'package.json'), '{"name":"myapp"}');
  await writeFile(join(appRoot, '.gitignore'), 'node_modules/\n');
  sessions = [];
  connectError = null;
  connectFailures = [];
  setupShell = () => {};
});
afterEach(async () => {
  await fake.stop();
});

interface Harness {
  ctx: DeployContext;
  logs: string[];
  abort: AbortController;
}

function harness(opts: { manifest?: Record<string, unknown>; targetConfig?: Record<string, unknown>; argv?: string[] } = {}): Harness {
  const logs: string[] = [];
  const abort = new AbortController();
  return {
    logs,
    abort,
    ctx: {
      root: appRoot,
      target: 'mieweb',
      manifest: opts.manifest ?? { name: 'myapp', vars: { GREETING: 'hi' } },
      targetConfig: opts.targetConfig ?? { siteId: 1 },
      argv: opts.argv ?? [],
      logger: {
        info: (m) => logs.push(`info:${m}`),
        warn: (m) => logs.push(`warn:${m}`),
        error: (m) => logs.push(`error:${m}`),
      },
      signal: abort.signal,
    },
  };
}

function provider(env: ProviderEnv = {}, options: ProviderOptions = {}) {
  return createProvider(
    { HOME: dir, MIEWEB_OS_URL: fake.url, MIEWEB_OS_TOKEN: TOKEN, MIEWEB_OS_CREDENTIALS: join(dir, `creds-${Math.random()}.json`), ...env },
    {
      pollIntervalMs: 5,
      sshRetryDelayMs: 5,
      connectSsh: async (target) => {
        if (connectError) throw connectError;
        const next = connectFailures.shift();
        if (next) throw next;
        const shell = new FakeShell(remoteDir);
        setupShell(shell);
        sessions.push({ target, shell });
        return shell;
      },
      ...options,
    },
  );
}

describe('contract', () => {
  test('passes structural conformance', async () => {
    const report = await runProviderConformance(provider(), { target: 'mieweb', manifest: { name: 'myapp' } });
    assert.deepEqual(report.failures, []);
  });

  test('passes live conformance (handle stability) against the fake Manager', async () => {
    const report = await runProviderConformance(provider(), {
      target: 'mieweb',
      manifest: { name: 'myapp' },
      targetConfig: { siteId: 1 },
      root: appRoot,
      live: true,
    });
    assert.deepEqual(report.failures, []);
    assert.equal(fake.containers.length, 1);
  });

  test('supports only the mieweb target; dev is omitted, tail is implemented', () => {
    const p = provider();
    assert.equal(p.name, 'opensource-server');
    assert.equal(p.supports('mieweb'), true);
    assert.equal(p.supports('cloudflare'), false);
    assert.equal(p.dev, undefined);
    assert.equal(typeof p.tail, 'function');
  });
});

describe('exec', () => {
  const argv = ['tool', 'two words', '', '$literal', '--site'];
  const request = { siteId: 7, containerId: 12, argv };
  const result = {
    stdout: '/wA=', stderr: 'ZXJy', exitCode: 17, stdoutTruncated: true, stderrTruncated: false,
  };

  test('sends one authenticated POST to the specified guest and preserves arguments, bytes and status', async () => {
    const h = harness({ targetConfig: { instanceUrl: fake.url, siteId: 1 } });
    const credentialEnv = { MIEWEB_OS_CREDENTIALS: join(appRoot, 'creds.json') };
    await writeCredential(credentialEnv, fake.url, {
      token: TOKEN, apiKeyId: 'test', savedAt: new Date().toISOString(),
    });
    const calls: Request[] = [];
    const p = provider({ ...credentialEnv, MIEWEB_OS_TOKEN: undefined, MIEWEB_OS_URL: undefined }, {
      fetch: async (input) => {
        calls.push(new Request(input));
        return Response.json({ data: result });
      },
    });
    const output = await p.exec(h.ctx, request);
    assert.equal(calls.length, 1);
    const [call] = calls as [Request];
    assert.equal(call.method, 'POST');
    assert.equal(call.url, `${fake.url}/api/v1/sites/7/containers/12/exec`);
    assert.equal(call.headers.get('authorization'), `Bearer ${TOKEN}`);
    assert.deepEqual(await call.json(), { argv });
    assert.deepEqual(output, { ...result, stdout: Buffer.from([255, 0]), stderr: Buffer.from('err') });
    assert.deepEqual(h.logs, []);
    assert.deepEqual(sessions, []);
  });

  test('preserves a guest permission denial', async () => {
    const p = provider({}, { fetch: async () => Response.json({
      error: { code: 'forbidden', message: 'Container owner required' },
    }, { status: 403 }) });
    await assert.rejects(p.exec(harness().ctx, request), { name: 'ManagerApiError', status: 403, code: 'forbidden' });
  });

  test('reports an unknown outcome on a dropped connection and never replays the command', async () => {
    let calls = 0;
    const p = provider({}, { fetch: async () => { calls++; throw new Error('socket closed'); } });
    await assert.rejects(p.exec(harness().ctx, request), /outcome unknown.*socket closed/i);
    assert.equal(calls, 1);
  });

  test('rejects malformed Manager results before reporting a guest exit', async () => {
    for (const data of [null, { ...result, stdout: '?bad' }, { ...result, stderr: null },
      { ...result, stdout: Buffer.alloc(65537).toString('base64') },
      { ...result, exitCode: null }, { ...result, exitCode: 256 }, { ...result, stdoutTruncated: 0 }]) {
      const p = provider({}, { fetch: async () => Response.json({ data }) });
      await assert.rejects(p.exec(harness().ctx, request), /outcome unknown.*Invalid/i);
    }
  });
});

describe('deploy', () => {
  test('creates the container with http + ssh services, env, and the data volume', async () => {
    await mkdir(join(dir, '.mieweb'), { recursive: true });
    await writeFile(join(dir, '.mieweb', 'known_hosts'), '[ssh.example.test]:2000 SHA256:stale\n[other]:22 SHA256:keep\n');
    const h = harness();
    const result = await provider({ MIEWEB_OS_SECRET_API_KEY: 'k' }).deploy(h.ctx);

    assert.equal(fake.containers.length, 1);
    const c = fake.containers[0]!;
    assert.equal(c.hostname, 'myapp');
    assert.equal(c.template, 'ghcr.io/mieweb/opensource-server/cloud:latest');
    assert.deepEqual(c.volumes.map(({ name, mountPath, mode }) => ({ name, mountPath, mode })), [
      { name: 'data', mountPath: '/mnt/data', mode: 'rw' },
    ]);
    assert.equal(c.services.length, 2);
    assert.deepEqual(
      c.services.filter((x) => x.type === 'transport').map((x) => [x.internalPort, x.transportService!.protocol]),
      [[22, 'tcp']],
    );
    assert.deepEqual(c.services[0]!.httpService, {
      externalHostname: 'myapp',
      externalDomainId: 7,
      backendProtocol: 'http',
      authRequired: false,
    });
    assert.equal(c.services[0]!.internalPort, 8787);
    assert.equal(c.environmentVars.GREETING, 'hi');
    assert.equal(c.environmentVars.API_KEY, 'k');
    assert.equal(c.environmentVars.MIEWEB_APP_SOURCE, undefined);

    // id is the hypervisor VMID read back after the job, not the DB id.
    assert.deepEqual(result, {
      url: 'https://myapp.apps.example.test',
      resources: [{ binding: 'myapp', kind: 'container', id: c.containerId }],
    });
    assert.notEqual(c.containerId, String(c.id));
    assert.ok(h.logs.some((l) => l.includes('[job ')), 'job output is forwarded to the logger');
    assert.ok(!fake.requests.some((r) => r.path.startsWith('/jobs/') && r.path.endsWith('/stream')));

    // Fresh container: forget the stale host key, wait for SSH, sync, restart.
    const sshPort = c.services.find((x) => x.internalPort === 22)!.transportService!.externalPort;
    assert.equal(sshPort, 2000);
    assert.equal(await readFile(join(dir, '.mieweb', 'known_hosts'), 'utf8'), '[other]:22 SHA256:keep\n');
    assert.equal(sessions.length, 1);
    assert.deepEqual(sessions[0]!.target, { host: 'ssh.example.test', port: sshPort, user: 'alice' }, 'ssh user = Manager account');
    assert.equal(await readFile(join(remoteDir, 'package.json'), 'utf8'), '{"name":"myapp"}');
    assert.match(sessions[0]!.shell.commands.at(-1)!, /systemctl restart app\.service/);
    assert.equal(sessions[0]!.shell.closed, true);
  });

  test('redeploy with no config change only syncs code (no Manager writes)', async () => {
    const p = provider();
    const first = await p.deploy(harness().ctx);
    const writes = fake.requests.filter((r) => r.method !== 'GET').length;
    await writeFile(join(appRoot, 'new.js'), 'x');

    const h = harness();
    const second = await p.deploy(h.ctx);
    assert.deepEqual(second, first);
    assert.equal(fake.requests.filter((r) => r.method !== 'GET').length, writes);
    assert.equal(sessions.length, 2);
    assert.equal(await readFile(join(remoteDir, 'new.js'), 'utf8'), 'x');
    assert.ok(h.logs.some((l) => l.includes('configuration is up to date')));
  });

  test('sync user / host overrides and sync: false', async () => {
    const p = provider({ MIEWEB_OS_SSH_USER: 'root' });
    await p.deploy(harness({ targetConfig: { siteId: 1, sshHost: '10.0.0.5' } }).ctx);
    assert.deepEqual(sessions[0]!.target, { host: '10.0.0.5', port: 2000, user: 'root' });

    const h = harness({ targetConfig: { siteId: 1, sync: false } });
    await p.deploy(h.ctx);
    assert.equal(sessions.length, 1);
    assert.ok(h.logs.some((l) => l.includes('sync disabled')));
  });

  test('transient SSH failures after create are retried', async () => {
    connectFailures = [
      new SshError('network', 'SSH connection to ssh.example.test:2000 failed: connect ECONNREFUSED'),
      new SshError('network', 'SSH connection to ssh.example.test:2000 failed: Timed out while waiting for handshake'),
      new SshError('auth', 'SSH authentication as alice@ssh.example.test:2000 failed.'),
    ];
    const h = harness();
    const result = await provider().deploy(h.ctx);
    assert.equal(result.resources.length, 1);
    assert.equal(connectFailures.length, 0);
    assert.equal(sessions.length, 1);
    assert.equal(h.logs.filter((l) => l.includes('SSH not ready yet')).length, 3);
  });

  test('SSH retries stop at the time budget', async () => {
    connectError = new SshError('network', 'SSH connection to ssh.example.test:2000 failed: connect ECONNREFUSED');
    const p = provider({}, { sshTimeoutMs: 60, sshRetryDelayMs: 10 });
    await assert.rejects(p.deploy(harness().ctx), /ECONNREFUSED/);
  });

  test('auth failures on an existing container and host-key changes are not retried', async () => {
    const p = provider();
    await p.deploy(harness().ctx);
    connectFailures = [new SshError('auth', 'SSH authentication as alice failed.')];
    await assert.rejects(p.deploy(harness().ctx), /SSH authentication as alice failed/);
    connectFailures = [new SshError('hostkey', 'SSH host key for x changed')];
    await assert.rejects(p.deploy(harness().ctx), /host key for x changed/);
  });

  test('an app without package.json fails before touching the Manager', async () => {
    await rm(join(appRoot, 'package.json'));
    await assert.rejects(provider().deploy(harness().ctx), /has no package\.json/);
    assert.equal(fake.requests.length, 0);
  });

  test('an SSH failure fails the deploy', async () => {
    connectError = new SshError('auth', 'SSH authentication as alice@ssh.example.test:2000 failed.');
    const p = provider({}, { sshTimeoutMs: 100 });
    await assert.rejects(p.deploy(harness().ctx), /SSH authentication as alice/);
  });

  test('old source/ref settings are rejected with an explanation', async () => {
    await assert.rejects(
      provider().deploy(harness({ targetConfig: { siteId: 1, source: 'https://x/y' } }).ctx),
      /syncs your local worktree/,
    );
  });

  test('redeploy with the same image updates in place and keeps the MinIO secret', async () => {
    const p = provider();
    const first = await p.deploy(harness().ctx);
    const pw = fake.containers[0]!.environmentVars.MINIO_ROOT_PASSWORD;

    const h = harness({
      manifest: { name: 'myapp', vars: { GREETING: 'hello' } },
      targetConfig: { siteId: 1, authRequired: true },
    });
    const second = await p.deploy(h.ctx);

    assert.deepEqual(second, first);
    assert.equal(fake.containers.length, 1);
    const c = fake.containers[0]!;
    assert.equal(c.environmentVars.MINIO_ROOT_PASSWORD, pw);
    assert.equal(c.environmentVars.GREETING, 'hello');
    assert.equal(c.services.length, 2);
    assert.equal(c.services.find((x) => x.type === 'http')!.httpService!.authRequired, true);
    const put = fake.requests.find((r) => r.method === 'PUT')!;
    assert.equal(put.body.restart, true);
    assert.equal(put.body.volumes, undefined, 'volume already attached');
    assert.ok(!fake.requests.some((r) => r.method === 'DELETE'));
  });

  test('changing the port replaces the http service', async () => {
    const p = provider();
    await p.deploy(harness().ctx);
    const oldId = fake.containers[0]!.services[0]!.id;
    await p.deploy(harness({ targetConfig: { siteId: 1, port: 3000 } }).ctx);
    const svcs = fake.containers[0]!.services.filter((x) => x.type === 'http');
    assert.equal(svcs.length, 1);
    assert.notEqual(svcs[0]!.id, oldId);
    assert.equal(svcs[0]!.internalPort, 3000);
  });

  test('an existing container without the data volume gets it attached', async () => {
    fake.seedContainer({ hostname: 'myapp' });
    await provider().deploy(harness().ctx);
    const put = fake.requests.find((r) => r.method === 'PUT')!;
    assert.deepEqual(put.body.volumes, [{ name: 'data', mountPath: '/mnt/data', mode: 'rw' }]);
  });

  test('image change → delete + recreate, carrying the MinIO secret', async () => {
    fake.seedContainer({
      hostname: 'myapp',
      template: 'ghcr.io/mieweb/opensource-server/cloud:old',
      environmentVars: { MINIO_ROOT_USER: 'mieweb', MINIO_ROOT_PASSWORD: 'persisted' },
      volumes: [{ id: 1, name: 'data', mountPath: '/mnt/data', mode: 'rw' }],
    });
    const h = harness({ targetConfig: { siteId: 1, image: 'ghcr.io/mieweb/opensource-server/cloud:sha-new' } });
    await provider().deploy(h.ctx);
    const methods = fake.requests.filter((r) => r.method !== 'GET').map((r) => r.method);
    assert.deepEqual(methods, ['DELETE', 'POST']);
    const c = fake.containers[0]!;
    assert.equal(c.template, 'ghcr.io/mieweb/opensource-server/cloud:sha-new');
    assert.equal(c.environmentVars.MINIO_ROOT_PASSWORD, 'persisted');
    assert.ok(h.logs.some((l) => l.includes('Recreating')));
  });

  test('a container whose create failed is recreated, not updated', async () => {
    fake.seedContainer({ hostname: 'myapp', containerId: null, status: 'failed' });
    const h = harness();
    const result = await provider().deploy(h.ctx);
    const methods = fake.requests.filter((r) => r.method !== 'GET').map((r) => r.method);
    assert.deepEqual(methods, ['DELETE', 'POST']);
    assert.equal(result.resources[0]!.id, fake.containers[0]!.containerId);
    assert.ok(h.logs.some((l) => l.includes('not provisioned (status failed)')));
  });

  test('AI binding requests a GPU only when the site has one; nvidia drift recreates', async () => {
    fake.nvidiaAvailable = true;
    fake.seedContainer({ hostname: 'myapp' });
    await provider().deploy(harness({ manifest: { name: 'myapp', ai: { binding: 'AI' } } }).ctx);
    assert.equal(fake.containers[0]!.nvidiaRequested, true);
    assert.ok(fake.requests.some((r) => r.method === 'DELETE'));
  });

  test('a recreate clears the stale host-key pin even with sync: false', async () => {
    await mkdir(join(dir, '.mieweb'), { recursive: true });
    await writeFile(join(dir, '.mieweb', 'known_hosts'), '[ssh.example.test]:2000 SHA256:stale\n');
    await provider().deploy(harness({ targetConfig: { siteId: 1, sync: false } }).ctx);
    assert.equal(sessions.length, 0);
    assert.equal(await readFile(join(dir, '.mieweb', 'known_hosts'), 'utf8'), '');
  });

  test('a read-only /mnt/data fails the deploy', async () => {
    fake.seedContainer({ hostname: 'myapp', volumes: [{ id: 9, name: 'data', mountPath: '/mnt/data', mode: 'ro' }] });
    await assert.rejects(provider().deploy(harness().ctx), /attached read-only.*need to write/);
    assert.ok(!fake.requests.some((r) => r.method === 'PUT'));
  });

  test('secret values are masked in relayed job output', async () => {
    fake.extraJobLog = 'Config: {"env":"API_KEY=topsecret\u0000PORT=8787"}';
    const h = harness();
    await provider({ MIEWEB_OS_SECRET_API_KEY: 'topsecret' }).deploy(h.ctx);
    const jobLines = h.logs.filter((l) => l.includes('[job '));
    assert.ok(jobLines.some((l) => l.includes('API_KEY=***')));
    assert.ok(!h.logs.some((l) => l.includes('topsecret')));
  });

  test('a hostname owned by someone else is a clear error', async () => {
    fake.seedContainer({ hostname: 'myapp', owner: 'bob' });
    await assert.rejects(provider().deploy(harness().ctx), /409 conflict/);
  });

  test('dropped connections while polling are retried', async () => {
    fake.dropJobPolls = 2;
    const result = await provider().deploy(harness().ctx);
    assert.equal(result.resources.length, 1);
    assert.equal(fake.dropJobPolls, 0);
  });

  test('a Manager without volume support: warn (also on create), and redeploys stay sync-only', async () => {
    fake.noVolumes = true;
    const p = provider();
    const first = harness();
    await p.deploy(first.ctx);
    assert.ok(first.logs.some((l) => l.startsWith('warn:This Manager does not support volumes')));
    const writes = fake.requests.filter((r) => r.method !== 'GET').length;
    const h = harness();
    await p.deploy(h.ctx);
    assert.equal(fake.requests.filter((r) => r.method !== 'GET').length, writes, 'no PUT/restart');
    assert.ok(h.logs.some((l) => l.startsWith('warn:This Manager does not support volumes')));
    assert.equal(sessions.length, 2);
  });

  test('a failed job fails the deploy with its output', async () => {
    fake.jobOutcome = 'failure';
    await assert.rejects(provider().deploy(harness().ctx), /job \d+ ended with status "failure":\nstarting\ndone/);
  });

  test('abort cancels job polling', async () => {
    let release!: () => void;
    fake.jobGate = new Promise((r) => (release = r));
    const h = harness();
    const run = provider().deploy(h.ctx);
    setTimeout(() => h.abort.abort(new Error('user cancelled')), 50);
    await assert.rejects(run, /user cancelled/);
    release();
  });

  test('config errors are reported before any request', async () => {
    await assert.rejects(provider().deploy(harness({ manifest: { name: 'Bad_Name' } }).ctx), /DNS label/);
    await assert.rejects(provider().deploy(harness({ targetConfig: { siteId: 1, domain: 'nope.test' } }).ctx), /not available/);
    assert.ok(fake.requests.every((r) => r.method === 'GET'));
  });

  test('no siteId: uses the only site, prompts among several, errors when not interactive', async () => {
    const only = harness({ targetConfig: {} });
    await provider().deploy(only.ctx);
    assert.ok(fake.requests.some((r) => r.path.startsWith('/sites/1/containers')));
    assert.ok(only.logs.some((l) => l.includes('Set targets.mieweb.siteId to 1')), 'hint when the host cannot persist');

    // Host with persistTargetConfig: the choice is saved, no hint.
    const saved: Record<string, unknown>[] = [];
    const h = harness({ targetConfig: {} });
    await provider().deploy({ ...h.ctx, persistTargetConfig: async (p) => { saved.push({ ...p }); return true; } });
    assert.deepEqual(saved, [{ siteId: 1 }]);
    assert.ok(!h.logs.some((l) => l.includes('Set targets.mieweb.siteId')));

    fake.sites = [{ id: 1, name: 'site-one' }, { id: 2, name: 'site-two' }];
    try {
      const asked: string[] = [];
      const answers = ['nope', 'site-one'];
      const p = provider({}, { prompt: async (q) => { asked.push(q); return answers.shift() ?? null; } });
      await p.deploy(harness({ targetConfig: {} }).ctx);
      assert.equal(asked.length, 2);
      assert.match(asked[0] ?? '', /1\) site-one\n  2\) site-two/);

      await assert.rejects(
        provider({}, { prompt: async () => null }).deploy(harness({ targetConfig: {} }).ctx),
        /siteId is required[\s\S]*2\) site-two/,
      );
    } finally {
      fake.sites = [{ id: 1, name: 'site-one' }];
    }
  });

  test('401 → AuthError with a login hint; no token → AuthError without a request', async () => {
    const bad = provider({ MIEWEB_OS_TOKEN: 'wrong' });
    await assert.rejects(bad.deploy(harness().ctx), (err: unknown) => {
      assert.ok(err instanceof AuthError);
      assert.match((err as AuthError).hint ?? '', /MIEWEB_OS_TOKEN/);
      return true;
    });
    const before = fake.requests.length;
    await assert.rejects(provider({ MIEWEB_OS_TOKEN: '' }).deploy(harness().ctx), AuthError);
    assert.equal(fake.requests.length, before);
  });

  test('never reads secrets from targetConfig', async () => {
    const h = harness({ targetConfig: { siteId: 1, token: TOKEN, apiKey: TOKEN } });
    await assert.rejects(provider({ MIEWEB_OS_TOKEN: '' }).deploy(h.ctx), AuthError);
  });
});

describe('tail', () => {
  test('streams app.service journal lines to the logger over SSH', async () => {
    const p = provider();
    await p.deploy(harness().ctx);
    setupShell = (s) => {
      s.streamScript = {
        chunks: [['line one\nline t', 'stdout'], ['wo\n', 'stdout'], ['oops\n', 'stderr'], ['tail-no-newline', 'stdout']],
        code: 0,
      };
    };
    const h = harness({ argv: ['-n', '20', '--no-follow', '--since', '-1h'] });
    await p.tail!(h.ctx);
    const shell = sessions.at(-1)!.shell;
    assert.equal(shell.commands.at(-1), 'sudo journalctl -u app.service -o cat --no-pager -n 20 --since -1h');
    assert.equal(shell.closed, true);
    const out = h.logs.filter((l) => !l.includes('Tailing') && !l.includes('Connecting'));
    assert.deepEqual(out, ['info:line one', 'info:line two', 'warn:oops', 'info:tail-no-newline']);
  });

  test('follows by default until aborted', async () => {
    const p = provider();
    await p.deploy(harness().ctx);
    setupShell = (s) => {
      s.streamScript = { chunks: [['hello\n', 'stdout']], code: 0, hang: true };
    };
    const h = harness();
    const run = p.tail!(h.ctx);
    setTimeout(() => h.abort.abort(), 30);
    await run;
    assert.match(sessions.at(-1)!.shell.commands.at(-1)!, / -n 100 -f$/);
    assert.ok(h.logs.includes('info:hello'));
  });

  test('a dropped SSH connection fails tail instead of ending quietly', async () => {
    const p = provider();
    await p.deploy(harness().ctx);
    setupShell = (s) => {
      s.streamScript = { chunks: [['hello\n', 'stdout']], code: -1 };
    };
    await assert.rejects(p.tail!(harness().ctx), /SSH connection closed; log streaming stopped/);
  });

  test('errors: no container, bad args, journalctl failure', async () => {
    const p = provider();
    await assert.rejects(p.tail!(harness().ctx), /No container "myapp".*mieweb deploy/);
    await assert.rejects(p.tail!(harness({ argv: ['--bogus'] }).ctx), /Unknown tail option/);
    await assert.rejects(p.tail!(harness({ argv: ['--since', '$(rm -rf /)'] }).ctx), /not a valid time/);
    await assert.rejects(p.tail!(harness({ argv: ['--since', '--no-follow'] }).ctx), /--since needs a value/);
    await p.deploy(harness().ctx);
    setupShell = (s) => {
      s.streamScript = { chunks: [], code: 1 };
    };
    await assert.rejects(p.tail!(harness().ctx), /journalctl exited with code 1/);
  });
});

describe('destroy', () => {
  test('deletes by hostname; no-op when absent', async () => {
    const p = provider();
    await p.deploy(harness().ctx);
    const h = harness();
    await p.destroy!(h.ctx);
    assert.equal(fake.containers.length, 0);
    assert.ok(h.logs.some((l) => l.includes('data is kept') && l.includes('reattached when alice deploys "myapp"')));

    const h2 = harness();
    await p.destroy!(h2.ctx);
    assert.ok(h2.logs.some((l) => l.includes('nothing to destroy')));
  });

  test('tail and destroy still work when a deploy-only setting is invalid', async () => {
    const p = provider();
    await p.deploy(harness().ctx);
    // e.g. a typo'd port, a retired option and an unsupported service.
    const broken = { siteId: 1, port: 70000, source: 'git', services: [{ type: 'srv', internalPort: 1 }] };
    await assert.rejects(p.deploy(harness({ targetConfig: broken }).ctx), /ConfigError|TCP port|source/);
    await p.tail!(harness({ targetConfig: broken, argv: ['--no-follow'] }).ctx);
    await p.destroy!(harness({ targetConfig: broken }).ctx);
    assert.equal(fake.containers.length, 0);
  });
});

describe('whoami', () => {
  test('env token', async () => {
    assert.deepEqual(await provider().whoami!(harness().ctx), { authenticated: true, account: 'alice', method: 'env' });
  });
  test('bad token / no token', async () => {
    assert.deepEqual(await provider({ MIEWEB_OS_TOKEN: 'nope' }).whoami!(harness().ctx), { authenticated: false, method: 'env' });
    assert.deepEqual(await provider({ MIEWEB_OS_TOKEN: '' }).whoami!(harness().ctx), { authenticated: false });
  });
});

describe('login / logout', () => {
  /** Browser approval stays entirely on Manager, as it would on a phone. */
  async function browser(url: string): Promise<void> {
    const page = await fetch(url);
    assert.equal(page.status, 200);
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 200);
  }

  test('device approval stores the key per instance; whoami and logout retain existing behavior', async () => {
    const creds = join(dir, 'login-creds.json');
    const env = { MIEWEB_OS_TOKEN: '', MIEWEB_OS_CREDENTIALS: creds };
    let opened = '';
    let time = 0;
    let browserDone = Promise.resolve();
    const waits: number[] = [];
    const p = provider(env, { login: {
      now: () => time,
      sleep: async (ms) => { await browserDone; waits.push(ms); time += ms; },
      openBrowser: (url) => { opened = url; browserDone = browser(url); },
    } });
    const h = harness({ argv: ['--instance', `${fake.url}/`] });
    await p.login!(h.ctx);
    const url = new URL(opened);
    assert.equal(url.pathname, '/api/v1/auth/cli/device');
    assert.equal(url.searchParams.size, 1);
    const userCode = url.searchParams.get('user_code')!;
    assert.match(userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.ok(h.logs.some((l) => l.includes(`Confirmation code: ${userCode}`)));
    assert.ok(h.logs.some((l) => l.includes('compare this code')));
    const deviceCode = fake.requests.find((r) => r.path === '/auth/cli/device/token')!.body.device_code;
    assert.match(deviceCode, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!h.logs.join('').includes(deviceCode));
    assert.ok(!opened.includes(deviceCode));
    assert.ok(!fake.requests.some((r) => r.path.includes('/callback')));
    assert.match(fake.requests.find((r) => r.path === '/auth/cli/device')!.body.client, /^mieweb-cli@/);
    assert.deepEqual(waits, [5000]);
    const stored = JSON.parse(await readFile(creds, 'utf8'));
    assert.deepEqual(Object.keys(stored.instances), [fake.url]);
    assert.equal(stored.instances[fake.url].token, 'minted-key');
    assert.equal(stored.instances[fake.url].apiKeyId, 'key-2');
    assert.equal((await stat(creds)).mode & 0o777, 0o600);
    assert.deepEqual(await p.whoami!(harness().ctx), { authenticated: true, account: 'alice', method: 'login' });
    fake.nextKey = { key: 'minted-key-2', id: 'key-3', user: 'alice' };
    await p.login!(h.ctx);
    assert.equal(fake.tokens.has('minted-key'), false);
    await p.logout!(harness().ctx);
    assert.equal(fake.tokens.has('minted-key-2'), false);
    assert.deepEqual(JSON.parse(await readFile(creds, 'utf8')).instances, {});
    assert.deepEqual(await p.whoami!(harness().ctx), { authenticated: false });
  });

  test('logout warns that an env token cannot be cleared', async () => {
    const h = harness();
    await provider({ MIEWEB_OS_CREDENTIALS: join(dir, 'none.json') }).logout!(h.ctx);
    assert.ok(h.logs.some((l) => l.startsWith('warn:MIEWEB_OS_TOKEN')));
    assert.ok(h.logs.some((l) => l.includes('Not logged in')));
  });
});
