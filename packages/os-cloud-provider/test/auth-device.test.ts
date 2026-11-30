import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { DeployContext } from '@mieweb/deploy-contract';
import { createProvider, type ProviderOptions } from '../src/index.ts';
import { FakeManager } from './fake-manager.ts';

let fake: FakeManager;
let dir: string;
beforeEach(async () => {
  fake = await new FakeManager().start();
  dir = await mkdtemp(join(tmpdir(), 'device-login-'));
});
afterEach(async () => { await fake.stop(); await rm(dir, { recursive: true, force: true }); });

function context() {
  const logs: string[] = [];
  const abort = new AbortController();
  const ctx: DeployContext = { root: dir, target: 'mieweb', manifest: {}, targetConfig: {}, argv: [], signal: abort.signal,
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) } };
  return { ctx, logs, abort };
}

function provider(options: ProviderOptions = {}, credentials = join(dir, 'credentials.json')) {
  return createProvider({ MIEWEB_OS_URL: fake.url, MIEWEB_OS_CREDENTIALS: credentials, MIEWEB_OS_TOKEN: '' }, options);
}

async function browser(url: string, decision = 'approve') {
  const page = await fetch(url);
  assert.equal(page.status, 200);
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }) });
  assert.equal(response.status, 200);
}

/** Advance waiting time without changing the protocol's advertised interval. */
function fastLogin(decision: 'approve' | 'deny' | 'pending' = 'approve') {
  let time = 0;
  let browserDone = Promise.resolve();
  const waits: number[] = [];
  const opened: string[] = [];
  return { waits, opened, hooks: {
    now: () => time,
    sleep: async (ms: number, signal: AbortSignal) => { signal.throwIfAborted(); await browserDone; waits.push(ms); time += ms; },
    openBrowser: (url: string) => { opened.push(url); if (decision !== 'pending') browserDone = browser(url, decision); },
  } };
}

function rewriteStart(patch: Record<string, unknown>): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    const response = await fetch(req, init);
    if (req.method === 'POST' && new URL(req.url).pathname.endsWith('/cli/device')) {
      const body = await response.json() as { data: Record<string, unknown> };
      Object.assign(body.data, patch);
      return Response.json(body);
    }
    return response;
  };
}

test('pending and slow_down honor increasing server intervals', async () => {
  const fast = fastLogin();
  fake.deviceInterval = 7;
  fake.devicePollErrors = [{ code: 'authorization_pending' }, { code: 'slow_down' }];
  await provider({ login: fast.hooks }).login!(context().ctx);
  assert.deepEqual(fast.waits, [7000, 7000, 12000]);
  assert.equal(fake.redeemed, 1);
});

test('network failures back off exponentially and pending restores the server interval', async () => {
  const fast = fastLogin();
  fake.dropDevicePolls = 2;
  fake.devicePollErrors = [{ code: 'authorization_pending' }];
  await provider({ login: fast.hooks }).login!(context().ctx);
  assert.deepEqual(fast.waits, [5000, 10000, 20000, 5000]);
});

test('poll rate limits honor Retry-After', async () => {
  const fast = fastLogin();
  fake.devicePollErrors = [{ code: 'rate_limited', status: 429, retryAfter: '30' }];
  await provider({ login: fast.hooks }).login!(context().ctx);
  assert.deepEqual(fast.waits, [5000, 30000]);
});

test('denial never stores or redeems a credential', async () => {
  const fast = fastLogin('deny');
  await assert.rejects(provider({ login: fast.hooks }).login!(context().ctx), /denied/);
  assert.equal(fake.redeemed, 0);
  await assert.rejects(readFile(join(dir, 'credentials.json')), { code: 'ENOENT' });
});

test('server expiry and used/invalid requests stop polling', async () => {
  for (const [code, message] of [['expired_token', /expired/], ['invalid_grant', /invalid or already used/]] as const) {
    const fast = fastLogin('pending');
    fake.devicePollErrors = [{ code }];
    const before = fake.requests.filter((r) => r.path === '/auth/cli/device/token').length;
    await assert.rejects(provider({ login: fast.hooks }).login!(context().ctx), message);
    assert.equal(fake.requests.filter((r) => r.path === '/auth/cli/device/token').length, before + 1);
  }
  assert.equal(fake.redeemed, 0);
});

test('server expiry and overall deadlines limit waiting and cancel abandoned requests', async () => {
  const fast = fastLogin('pending');
  fake.deviceExpiresIn = 12;
  await assert.rejects(provider({ login: fast.hooks }).login!(context().ctx), /Timed out/);
  assert.deepEqual(fast.waits, [5000, 5000, 2000]);
  assert.equal(fake.cancelledDevices, 1);
  const shorter = fastLogin('pending');
  fake.deviceExpiresIn = 300;
  await assert.rejects(provider({ login: { ...shorter.hooks, timeoutMs: 7000 } }).login!(context().ctx), /Timed out/);
  assert.deepEqual(shorter.waits, [5000, 2000]);
  assert.equal(fake.redeemed, 0);
  assert.equal(fake.cancelledDevices, 2);
});

test('an already-fired abort makes no requests', async () => {
  const h = context();
  h.abort.abort(new Error('user cancelled'));
  await assert.rejects(provider().login!(h.ctx), /user cancelled/);
  assert.equal(fake.requests.length, 0);
});

test('Ctrl-C aborts an in-flight poll and cleanup uses an independent signal', async () => {
  const fast = fastLogin('pending');
  let release!: () => void;
  fake.devicePollGate = new Promise((resolve) => { release = resolve; });
  const h = context();
  const p = provider({ login: fast.hooks, fetch: async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).pathname.endsWith('/device/token')) setTimeout(() => h.abort.abort(new Error('user cancelled')), 20);
    return fetch(req, init);
  } });
  try { await assert.rejects(p.login!(h.ctx), /user cancelled/); } finally { release(); }
  assert.equal(fake.cancelledDevices, 1);
  assert.equal(fake.redeemed, 0);
});

test('overall timeout aborts a stalled request and cleanup failure preserves the timeout', async () => {
  let releasePoll!: () => void;
  let releaseCancel!: () => void;
  fake.devicePollGate = new Promise((resolve) => { releasePoll = resolve; });
  fake.deviceCancelGate = new Promise((resolve) => { releaseCancel = resolve; });
  const started = Date.now();
  try {
    await assert.rejects(provider({ login: { timeoutMs: 100, sleep: async () => {}, openBrowser: () => {} } }).login!(context().ctx), /Timed out/);
  } finally { releasePoll(); releaseCancel(); }
  assert.ok(Date.now() - started < 3000, 'cleanup has its own bounded timeout');
  assert.equal(fake.redeemed, 0);
});

test('response-time abort revokes a newly issued key before it can be left untracked', async () => {
  const fast = fastLogin();
  const h = context();
  const p = provider({ login: fast.hooks, fetch: async (input, init) => {
    const req = new Request(input, init);
    const response = await fetch(req, init);
    if (new URL(req.url).pathname.endsWith('/device/token')) h.abort.abort(new Error('user cancelled'));
    return response;
  } });
  await assert.rejects(p.login!(h.ctx), /user cancelled/);
  assert.equal(fake.redeemed, 1);
  assert.equal(fake.cancelledDevices, 1);
  assert.equal(fake.tokens.has('minted-key'), false);
  await assert.rejects(readFile(join(dir, 'credentials.json')), { code: 'ENOENT' });
});

test('credential-cache write failure revokes the delivered key', async () => {
  await writeFile(join(dir, 'credentials.json'), 'invalid json');
  const fast = fastLogin();
  await assert.rejects(provider({ login: fast.hooks }).login!(context().ctx), /not valid JSON/);
  assert.equal(fake.redeemed, 1);
  assert.equal(fake.tokens.has('minted-key'), false);
  assert.equal(fake.cancelledDevices, 1);
});

test('old Managers fail with upgrade/API-key guidance and never use localhost callbacks', async () => {
  fake.noDeviceAuth = true;
  const fast = fastLogin();
  await assert.rejects(provider({ login: fast.hooks }).login!(context().ctx), /Upgrade the Manager.*MIEWEB_OS_TOKEN/);
  assert.deepEqual(fast.opened, []);
  assert.ok(!fake.requests.some((r) => r.path.includes('/callback')));
});

test('unsafe browser URLs and malformed device responses never open a browser or log secrets', async () => {
  for (const patch of [
    { verification_uri_complete: 'https://attacker.example/api/v1/auth/cli/device?user_code=AAAA-BBBB' },
    { verification_uri: `${fake.url}/other/api/v1/auth/cli/device` },
    { verification_uri_complete: `${fake.url}/api/v1/auth/cli/device?user_code=AAAA-BBBB&device_code=secret` },
    { user_code: 'malformed' },
    { expires_in: 0 },
  ]) {
    const fast = fastLogin();
    const h = context();
    await assert.rejects(provider({ login: fast.hooks, fetch: rewriteStart(patch) }).login!(h.ctx), /invalid|unsafe/);
    assert.deepEqual(fast.opened, []);
    assert.ok(!h.logs.join('').includes('secret'));
  }
  assert.equal(fake.redeemed, 0);
});

test('malformed success envelopes and HTTP redirects are rejected', async () => {
  for (const response of [Response.json({ unexpected: 'response' }), new Response(null, { status: 302, headers: { Location: 'https://attacker.example' } })]) {
    const fast = fastLogin();
    const p = provider({ login: fast.hooks, fetch: async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname.endsWith('/cli/device')) return response.clone();
      return fetch(req, init);
    } });
    await assert.rejects(p.login!(context().ctx), /invalid device sign-in response|could not start/);
    assert.deepEqual(fast.opened, []);
  }
});

test('concurrent logins keep browser decisions and private polling codes isolated', async () => {
  const yes = fastLogin();
  const no = fastLogin('deny');
  const outcomes = await Promise.allSettled([
    provider({ login: yes.hooks }, join(dir, 'approved.json')).login!(context().ctx),
    provider({ login: no.hooks }, join(dir, 'denied.json')).login!(context().ctx),
  ]);
  assert.equal(outcomes[0]!.status, 'fulfilled');
  assert.equal(outcomes[1]!.status, 'rejected');
  assert.notEqual(yes.opened[0], no.opened[0]);
  const secrets = fake.requests.filter((r) => r.path === '/auth/cli/device/token').map((r) => r.body.device_code);
  assert.equal(new Set(secrets).size, 2);
  assert.equal(fake.redeemed, 1);
});

test('a selected Manager base path is retained in API calls and browser approval', async () => {
  const h = context();
  const ctx = { ...h.ctx, argv: ['--instance', `${fake.url}/manager`] };
  let time = 0;
  let browserDone = Promise.resolve();
  const seen: string[] = [];
  const p = provider({ login: {
    now: () => time,
    sleep: async (ms) => { await browserDone; time += ms; },
    openBrowser: (url) => {
      assert.equal(new URL(url).pathname, '/manager/api/v1/auth/cli/device');
      browserDone = browser(url.replace('/manager/api/', '/api/'));
    },
  }, fetch: async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    seen.push(url.pathname);
    assert.ok(url.pathname.startsWith('/manager/api/v1/'));
    url.pathname = url.pathname.replace(/^\/manager/, '');
    const response = await fetch(new Request(url, req), init);
    if (req.method === 'POST' && url.pathname.endsWith('/cli/device')) {
      const body = await response.json() as { data: Record<string, unknown> };
      for (const field of ['verification_uri', 'verification_uri_complete']) {
        body.data[field] = String(body.data[field]).replace('/api/', '/manager/api/');
      }
      return Response.json(body);
    }
    return response;
  } });
  await p.login!(ctx);
  assert.ok(seen.includes('/manager/api/v1/auth/cli/device/token'));
  const stored = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8'));
  assert.equal(stored.instances[`${fake.url}/manager`].token, 'minted-key');
});

test('start rate limits provide retry guidance without opening a browser', async () => {
  const fast = fastLogin();
  const p = provider({ login: fast.hooks, fetch: async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).pathname.endsWith('/cli/device')) {
      return Response.json({ error: { code: 'rate_limited', message: 'private response body' } }, { status: 429, headers: { 'Retry-After': '20' } });
    }
    return fetch(req, init);
  } });
  await assert.rejects(p.login!(context().ctx), /Try again in 20 seconds/);
  assert.deepEqual(fast.opened, []);
});

test('a saved login succeeds after its sign-in deadline while stalled old-key cleanup aborts separately', async () => {
  const first = fastLogin();
  await provider({ login: first.hooks }).login!(context().ctx);
  fake.nextKey = { key: 'replacement-key', id: 'replacement-id', user: 'alice' };
  let release!: () => void;
  fake.revokeGate = new Promise((resolve) => { release = resolve; });
  const h = context();
  let time = 0;
  let browserDone = Promise.resolve();
  let deleteStarted = 0;
  let deleteSignal: AbortSignal | undefined;
  let savedBeforeDelete = false;
  const p = provider({ login: {
    timeoutMs: 1000,
    revokeTimeoutMs: 600,
    now: () => time,
    sleep: async () => { await browserDone; },
    openBrowser: (url) => { browserDone = browser(url); },
  }, fetch: async (input, init) => {
    const req = new Request(input, init);
    const response = req.method === 'DELETE' ? undefined : await fetch(req, init);
    if (req.method === 'POST' && new URL(req.url).pathname.endsWith('/cli/device')) {
      // Leave 300 ms in the sign-in budget once the request is issued. This
      // budget must stop governing the login as soon as the key is saved.
      time = 700;
    }
    if (req.method === 'DELETE') {
      const stored = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8'));
      savedBeforeDelete = stored.instances[fake.url].token === 'replacement-key';
      deleteSignal = init?.signal ?? undefined;
      deleteStarted = Date.now();
      return fetch(req, init);
    }
    return response!;
  } });
  try {
    await p.login!(h.ctx);
    assert.equal(savedBeforeDelete, true);
    assert.equal(deleteSignal?.aborted, true, 'stalled DELETE was aborted by its cleanup budget');
    assert.ok(Date.now() - deleteStarted >= 500, 'cleanup continued past the former sign-in budget');
    assert.ok(Date.now() - deleteStarted < 2000, 'cleanup remains bounded');
    assert.equal(fake.tokens.has('minted-key'), true, 'old key remains for manual deletion');
    assert.equal(fake.tokens.has('replacement-key'), true);
    const stored = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8'));
    assert.equal(stored.instances[fake.url].token, 'replacement-key');
    assert.ok(h.logs.some((line) => line.includes('Could not revoke API key key-2') && line.includes('delete it under API Keys')));
    assert.ok(h.logs.some((line) => line.includes('Logged in to')));
    assert.ok(!fake.requests.some((request) => request.path === '/auth/cli/device/cancel'));
  } finally { release(); }
});

test('legacy CSRF rejection gives upgrade guidance without misclassifying other errors', async () => {
  for (const { status, code, expected } of [
    { status: 403, code: 'csrf_invalid', expected: /Upgrade the Manager.*MIEWEB_OS_TOKEN/ },
    { status: 403, code: 'forbidden', expected: /^The Manager could not start device sign-in\.$/ },
    { status: 400, code: 'csrf_invalid', expected: /^The Manager could not start device sign-in\.$/ },
  ]) {
    const fast = fastLogin();
    const p = provider({ login: fast.hooks, fetch: async (input, init) => {
      const req = new Request(input, init);
      if (req.method === 'POST' && new URL(req.url).pathname.endsWith('/cli/device')) {
        return Response.json({ error: { code, message: 'Request blocked before routing' } }, { status });
      }
      return fetch(req, init);
    } });
    await assert.rejects(p.login!(context().ctx), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, expected);
      return true;
    });
    assert.deepEqual(fast.opened, []);
  }
});
