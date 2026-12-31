import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { DeployContext } from '@mieweb/deploy-contract';
import { createProvider, type ProviderOptions } from '../src/index.ts';
import { readCredential, type StoredCredential } from '../src/credentials.ts';
import { loginTokenSource } from '../src/tokens.ts';
import { CLI_CLIENT_ID } from '../src/oauth.ts';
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
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(`warn:${m}`), error: (m) => logs.push(m) } };
  return { ctx, logs, abort };
}

const credentialsFile = () => join(dir, 'credentials.json');
const env = (credentials = credentialsFile()) => ({ MIEWEB_OS_URL: fake.url, MIEWEB_OS_CREDENTIALS: credentials, MIEWEB_OS_TOKEN: '' });

function provider(options: ProviderOptions = {}, credentials = credentialsFile()) {
  return createProvider(env(credentials), options);
}

async function stored(credentials = credentialsFile()) {
  return JSON.parse(await readFile(credentials, 'utf8')).instances[fake.url];
}

/** The fake Manager's browser approval: the user types the public user code. */
async function browser(url: string, userCode: string, decision = 'approve') {
  const typed = `${url}?user_code=${userCode}`;
  const page = await fetch(typed);
  assert.equal(page.status, 200);
  const response = await fetch(typed, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }) });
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
    openBrowser: (url: string, userCode: string) => { opened.push(url); if (decision !== 'pending') browserDone = browser(url, userCode, decision); },
  } };
}

const isPoll = (r: { path: string; body?: any }) => r.path === '/oauth/token' && r.body?.grant_type?.endsWith('device_code');

/** Rewrite one JSON response (by request path) before the CLI sees it. */
function rewrite(pathname: string, patch: Record<string, unknown>): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    const response = await fetch(req, init);
    if (new URL(req.url).pathname === pathname) {
      const body = await response.json() as Record<string, unknown>;
      return Response.json({ ...body, ...patch }, { status: response.status });
    }
    return response;
  };
}

/** Log in through the fake browser; returns the provider. */
async function loggedIn(options: ProviderOptions = {}, credentials = credentialsFile()) {
  const p = provider({ ...options, login: fastLogin().hooks }, credentials);
  await p.login!(context().ctx);
  return p;
}

// --- login -----------------------------------------------------------------------------------

test('device login: the browser opens the plain code page, the code is printed to type; the login is saved as OAuth tokens', async () => {
  const fast = fastLogin();
  const h = context();
  await provider({ login: fast.hooks }).login!(h.ctx);

  assert.equal(fast.opened[0], `${fake.url}/oauth/device`);
  const userCode = [...fake.devices.values()][0]!.userCode;
  assert.match(userCode, /^[A-Z]{4}-[A-Z]{4}$/);
  assert.ok(h.logs.some((l) => l.includes(`Open ${fake.url}/oauth/device`) && l.includes(`enter the code: ${userCode}`)));
  const start = fake.requests.find((r) => r.path === '/oauth/device/auth')!;
  assert.deepEqual(start.body, { client_id: CLI_CLIENT_ID, scope: 'full_access' });
  const deviceCode = fake.requests.find(isPoll)!.body.device_code;
  assert.ok(!h.logs.join('').includes(deviceCode));
  assert.ok(!fast.opened[0]!.includes(deviceCode));

  const cred = await stored();
  assert.deepEqual(Object.keys(cred).sort(), ['accessToken', 'expiresAt', 'refreshToken', 'revocationEndpoint', 'savedAt', 'tokenEndpoint', 'user']);
  assert.equal(cred.user, 'alice');
  assert.equal(cred.tokenEndpoint, `${fake.url}/oauth/token`);
  assert.ok(Date.parse(cred.expiresAt) > Date.now() + 3500_000);
  assert.ok(h.logs.some((l) => l.includes(`Logged in to ${fake.url} as alice`)));
});

test('pending and slow_down honor increasing server intervals', async () => {
  const fast = fastLogin();
  fake.deviceInterval = 7;
  fake.devicePollErrors = [{ code: 'authorization_pending' }, { code: 'slow_down' }];
  await provider({ login: fast.hooks }).login!(context().ctx);
  assert.deepEqual(fast.waits, [7000, 7000, 12000]);
  assert.equal(fake.redeemed, 1);
});

test('without an advertised interval the CLI polls every 5 seconds (RFC 8628)', async () => {
  const fast = fastLogin();
  fake.deviceInterval = undefined;
  fake.devicePollErrors = [{ code: 'authorization_pending' }];
  await provider({ login: fast.hooks }).login!(context().ctx);
  assert.deepEqual(fast.waits, [5000, 5000]);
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
  fake.devicePollErrors = [{ code: 'temporarily_unavailable', status: 429, retryAfter: '30' }];
  await provider({ login: fast.hooks }).login!(context().ctx);
  assert.deepEqual(fast.waits, [5000, 30000]);
});

test('denial never stores a credential', async () => {
  const fast = fastLogin('deny');
  await assert.rejects(provider({ login: fast.hooks }).login!(context().ctx), /denied/);
  assert.equal(fake.redeemed, 0);
  await assert.rejects(readFile(credentialsFile()), { code: 'ENOENT' });
});

test('server expiry and used/invalid requests stop polling', async () => {
  for (const [code, message] of [['expired_token', /expired/], ['invalid_grant', /invalid or already used/]] as const) {
    const fast = fastLogin('pending');
    fake.devicePollErrors = [{ code }];
    const before = fake.requests.filter(isPoll).length;
    await assert.rejects(provider({ login: fast.hooks }).login!(context().ctx), message);
    assert.equal(fake.requests.filter(isPoll).length, before + 1);
  }
  assert.equal(fake.redeemed, 0);
});

test('the code lifetime and the overall deadline limit waiting', async () => {
  const fast = fastLogin('pending');
  fake.deviceExpiresIn = 12;
  await assert.rejects(provider({ login: fast.hooks }).login!(context().ctx), /Timed out/);
  assert.deepEqual(fast.waits, [5000, 5000, 2000]);
  const shorter = fastLogin('pending');
  fake.deviceExpiresIn = 600;
  await assert.rejects(provider({ login: { ...shorter.hooks, timeoutMs: 7000 } }).login!(context().ctx), /Timed out/);
  assert.deepEqual(shorter.waits, [5000, 2000]);
  assert.equal(fake.redeemed, 0);
});

test('an already-fired abort makes no requests', async () => {
  const h = context();
  h.abort.abort(new Error('user cancelled'));
  await assert.rejects(provider().login!(h.ctx), /user cancelled/);
  assert.equal(fake.requests.length, 0);
});

test('Ctrl-C aborts an in-flight poll', async () => {
  const fast = fastLogin('pending');
  let release!: () => void;
  fake.devicePollGate = new Promise((resolve) => { release = resolve; });
  const h = context();
  const p = provider({ login: fast.hooks, fetch: async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).pathname === '/oauth/token') setTimeout(() => h.abort.abort(new Error('user cancelled')), 20);
    return fetch(req, init);
  } });
  try { await assert.rejects(p.login!(h.ctx), /user cancelled/); } finally { release(); }
  assert.equal(fake.redeemed, 0);
});

test('the overall timeout aborts a stalled request', async () => {
  let release!: () => void;
  fake.devicePollGate = new Promise((resolve) => { release = resolve; });
  const started = Date.now();
  try {
    await assert.rejects(provider({ login: { timeoutMs: 100, sleep: async () => {}, openBrowser: () => {} } }).login!(context().ctx), /Timed out/);
  } finally { release(); }
  assert.ok(Date.now() - started < 3000);
  assert.equal(fake.redeemed, 0);
});

test('tokens received just before Ctrl-C are revoked, not left as a login nobody holds', async () => {
  const fast = fastLogin();
  const h = context();
  const p = provider({ login: fast.hooks, fetch: async (input, init) => {
    const req = new Request(input, init);
    const response = await fetch(req, init);
    if (new URL(req.url).pathname !== '/oauth/token') return response;
    const body = await response.text();
    h.abort.abort(new Error('user cancelled'));
    return new Response(body, response);
  } });
  await assert.rejects(p.login!(h.ctx), /user cancelled/);
  assert.equal(fake.redeemed, 1);
  assert.equal(fake.revocations, 1);
  assert.deepEqual(fake.liveGrants(), []);
  await assert.rejects(readFile(credentialsFile()), { code: 'ENOENT' });
});

test('a credential-cache write failure revokes the delivered login', async () => {
  await writeFile(credentialsFile(), 'invalid json');
  await assert.rejects(provider({ login: fastLogin().hooks }).login!(context().ctx), /not valid JSON/);
  assert.equal(fake.redeemed, 1);
  assert.deepEqual(fake.liveGrants(), []);
});

test('Managers without device sign-in fail with upgrade/API-key guidance and open no browser', async () => {
  for (const setup of [() => { fake.noOAuth = true; }, () => { fake.noDeviceAuth = true; }]) {
    fake.noOAuth = false;
    fake.noDeviceAuth = false;
    setup();
    const fast = fastLogin();
    await assert.rejects(provider({ login: fast.hooks }).login!(context().ctx), /Upgrade the Manager.*MIEWEB_OS_TOKEN/);
    assert.deepEqual(fast.opened, []);
  }
});

test('a Manager refusing the CLI client gives upgrade guidance', async () => {
  const fast = fastLogin();
  const p = provider({ login: fast.hooks, fetch: async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).pathname === '/oauth/device/auth') return Response.json({ error: 'unauthorized_client' }, { status: 400 });
    return fetch(req, init);
  } });
  await assert.rejects(p.login!(context().ctx), /Upgrade the Manager/);
  assert.deepEqual(fast.opened, []);
});

test('endpoints or browser URLs off the Manager origin, and malformed device responses, are refused', async () => {
  const cases: [string, Record<string, unknown>][] = [
    ['/.well-known/oauth-authorization-server', { token_endpoint: 'https://attacker.example/oauth/token' }],
    ['/.well-known/oauth-authorization-server', { device_authorization_endpoint: 'https://attacker.example/device' }],
    ['/.well-known/oauth-authorization-server', { revocation_endpoint: 'javascript:alert(1)' }],
    ['/oauth/device/auth', { verification_uri: 'https://attacker.example/oauth/device' }],
    ['/oauth/device/auth', { verification_uri: 'not a url' }],
    ['/oauth/device/auth', { user_code: 'malformed' }],
    ['/oauth/device/auth', { expires_in: 0 }],
    ['/oauth/device/auth', { device_code: 'has spaces in it' }],
  ];
  for (const [path, patch] of cases) {
    const fast = fastLogin();
    const h = context();
    await assert.rejects(provider({ login: fast.hooks, fetch: rewrite(path, patch) }).login!(h.ctx), /invalid|unsafe/, JSON.stringify(patch));
    assert.deepEqual(fast.opened, []);
  }
  assert.equal(fake.redeemed, 0);
});

test('the browser link carries nothing: a query on it is refused, verification_uri_complete is never opened', async () => {
  const withQuery = fastLogin();
  const p = provider({ login: withQuery.hooks, fetch: async (input, init) => {
    const req = new Request(input, init);
    const response = await fetch(req, init);
    if (new URL(req.url).pathname === '/oauth/device/auth') {
      const body = await response.json() as Record<string, string>;
      return Response.json({ ...body, verification_uri: `${body.verification_uri}?device_code=${body.device_code}` });
    }
    return response;
  } });
  await assert.rejects(p.login!(context().ctx), /unsafe/);
  assert.deepEqual(withQuery.opened, []);

  const fast = fastLogin();
  await provider({ login: fast.hooks, fetch: rewrite('/oauth/device/auth', {
    verification_uri_complete: 'https://attacker.example/oauth/device?user_code=BBBB-CCCC',
  }) }).login!(context().ctx);
  assert.deepEqual(fast.opened, [`${fake.url}/oauth/device`]);
});

test('non-JSON and redirect answers to the device request are rejected', async () => {
  for (const response of [new Response('<html>', { status: 200 }), new Response(null, { status: 302, headers: { Location: 'https://attacker.example' } })]) {
    const fast = fastLogin();
    const p = provider({ login: fast.hooks, fetch: async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname === '/oauth/device/auth') return response.clone();
      return fetch(req, init);
    } });
    await assert.rejects(p.login!(context().ctx), /invalid device sign-in response|could not start/);
    assert.deepEqual(fast.opened, []);
  }
});

test('concurrent logins keep browser decisions and device codes isolated', async () => {
  const yes = fastLogin();
  const no = fastLogin('deny');
  const outcomes = await Promise.allSettled([
    provider({ login: yes.hooks }, join(dir, 'approved.json')).login!(context().ctx),
    provider({ login: no.hooks }, join(dir, 'denied.json')).login!(context().ctx),
  ]);
  assert.equal(outcomes[0]!.status, 'fulfilled');
  assert.equal(outcomes[1]!.status, 'rejected');
  assert.equal(new Set(fake.requests.filter(isPoll).map((r) => r.body.device_code)).size, 2);
  assert.equal(fake.redeemed, 1);
});

test('start rate limits give retry guidance without opening a browser', async () => {
  const fast = fastLogin();
  const p = provider({ login: fast.hooks, fetch: async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).pathname === '/oauth/device/auth') {
      return Response.json({ error: 'temporarily_unavailable' }, { status: 429, headers: { 'Retry-After': '20' } });
    }
    return fetch(req, init);
  } });
  await assert.rejects(p.login!(context().ctx), /Try again in 20 seconds/);
  assert.deepEqual(fast.opened, []);
});

test('logging in again ends the previous login; a stalled revocation aborts on its own budget', async () => {
  await loggedIn();
  const firstToken = (await stored()).accessToken;
  let release!: () => void;
  fake.revocationGate = new Promise((resolve) => { release = resolve; });
  const h = context();
  let time = 0;
  let browserDone = Promise.resolve();
  let revokeStarted = 0;
  let savedBeforeRevoke = false;
  const p = provider({ login: {
    timeoutMs: 1000,
    revokeTimeoutMs: 600,
    now: () => time,
    sleep: async () => { await browserDone; },
    openBrowser: (url, userCode) => { browserDone = browser(url, userCode); },
  }, fetch: async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    // Leave 300 ms of the sign-in budget once the request is issued. It must
    // stop governing the login as soon as the new one is saved.
    if (path === '/oauth/device/auth') time = 700;
    if (path === '/oauth/revoke') {
      savedBeforeRevoke = (await stored()).accessToken !== firstToken;
      revokeStarted = Date.now();
    }
    return fetch(req, init);
  } });
  try {
    await p.login!(h.ctx);
    assert.equal(savedBeforeRevoke, true);
    assert.ok(Date.now() - revokeStarted >= 500, 'cleanup continued past the former sign-in budget');
    assert.ok(Date.now() - revokeStarted < 2000, 'cleanup remains bounded');
    assert.ok(h.logs.some((l) => l.includes('Could not end the previous login') && l.includes('Authorized apps')));
    assert.ok(h.logs.some((l) => l.includes('Logged in to')));
    assert.equal(fake.liveGrants().length, 2, 'the old login remains for manual revocation');
  } finally { release(); }
});

// --- using a login: refresh, revocation, logout --------------------------------------------

test('an expired access token is refreshed and the rotated tokens are saved', async () => {
  const p = await loggedIn();
  const before = await stored();
  fake.expireAccessTokens();
  assert.deepEqual(await p.whoami!(context().ctx), { authenticated: true, account: 'alice', method: 'login' });
  assert.equal(fake.refreshed, 1);
  const after = await stored();
  assert.notEqual(after.accessToken, before.accessToken);
  assert.notEqual(after.refreshToken, before.refreshToken);
  // The saved token is current: the next command doesn't refresh again.
  await p.whoami!(context().ctx);
  assert.equal(fake.refreshed, 1);
});

test('a token about to expire is refreshed before it is used', async () => {
  fake.accessTokenTtl = 30;
  const p = await loggedIn();
  const requestsBefore = fake.requests.length;
  await p.whoami!(context().ctx);
  assert.equal(fake.refreshed, 1);
  const sent = fake.requests.slice(requestsBefore).map((r) => r.path);
  assert.deepEqual(sent, ['/oauth/token', '/session'], 'no request goes out with the stale token');
});

test('concurrent commands refresh once and never reuse a refresh token', async () => {
  await loggedIn();
  fake.expireAccessTokens();
  let release!: () => void;
  fake.refreshGate = new Promise((resolve) => { release = resolve; });
  const cred = (await readCredential(env(), fake.url)) as StoredCredential;
  // Separate token sources, as separate processes would have.
  const a = loginTokenSource(env(), fake.url, cred);
  const b = loginTokenSource(env(), fake.url, cred);
  const both = Promise.all([a.refresh(cred.accessToken), b.refresh(cred.accessToken)]);
  setTimeout(release, 50);
  const [ta, tb] = await both;
  assert.ok(ta);
  assert.equal(ta, tb);
  assert.equal(fake.refreshed, 1);
  assert.equal(fake.revokedGrants.size, 0);
});

test('a login revoked on the Manager signs the CLI out', async () => {
  const p = await loggedIn();
  for (const grant of fake.liveGrants()) fake.revokeGrant(grant);
  assert.deepEqual(await p.whoami!(context().ctx), { authenticated: false, method: 'login' });
  assert.equal(await readCredential(env(), fake.url), null);
});

test('logout revokes the login on the Manager and clears the cache', async () => {
  const p = await loggedIn();
  const h = context();
  await p.logout!(h.ctx);
  assert.equal(fake.revocations, 1);
  assert.deepEqual(fake.liveGrants(), []);
  assert.deepEqual(JSON.parse(await readFile(credentialsFile(), 'utf8')).instances, {});
  assert.ok(h.logs.some((l) => l.includes(`Logged out of ${fake.url}`)));
  assert.deepEqual(await p.whoami!(context().ctx), { authenticated: false });
});

test('logout warns when the Manager cannot revoke the login', async () => {
  const p = await loggedIn();
  fake.failRevocations = true;
  const h = context();
  await p.logout!(h.ctx);
  assert.ok(h.logs.some((l) => l.startsWith('warn:Could not end the previous login')));
  assert.deepEqual(JSON.parse(await readFile(credentialsFile(), 'utf8')).instances, {});
});

test('an API key saved by an older CLI counts as no login and is replaced by the next one', async () => {
  fake.addToken('legacy-key', 'alice', 'key-9');
  await writeFile(credentialsFile(), JSON.stringify({ version: 1, instances: { [fake.url]: { token: 'legacy-key', apiKeyId: 'key-9', savedAt: new Date().toISOString() } } }));
  const p = provider({ login: fastLogin().hooks });
  assert.deepEqual(await p.whoami!(context().ctx), { authenticated: false });
  await p.login!(context().ctx);
  assert.equal(typeof (await stored()).refreshToken, 'string');
  assert.equal(fake.tokens.has('legacy-key'), true, 'the key is left for the user to delete');
});

test('the client ID is the metadata document every Manager ships', async () => {
  const shipped = JSON.parse(await readFile(new URL('../../../create-a-container/contrib/oauth-metadata.d/mieweb-cli.json', import.meta.url), 'utf8'));
  assert.equal(CLI_CLIENT_ID, shipped.client_id);
});
