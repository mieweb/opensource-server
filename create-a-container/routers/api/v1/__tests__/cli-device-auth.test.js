/** Real middleware, sessions, CSRF and database; the CLI and phone have separate clients. */
const request = require('supertest');
const { buildApp, bearer } = require('../../../../tests/helpers/app');
const { resetDb, closeDb, createUser, createApiKey } = require('../../../../tests/helpers/db');
const { ApiKey } = require('../../../../models');
const apiKeys = require('../../../../resources/apikeys/service');

const BASE = '/api/v1/auth/cli/device';
let app;
let alice;
let bob;
let ipSequence = 10;
let remote;
let advance;

function field(html, name) {
  const match = html.match(new RegExp(`name="${name}" value="([^"]+)"`));
  return match && match[1];
}

async function login(user = 'alice') {
  const agent = request.agent(app);
  const csrf = await agent.get('/api/v1/csrf-token').set(...remote);
  const res = await agent.post('/api/v1/auth/login').set(...remote)
    .set('X-CSRF-Token', csrf.body.data.csrfToken)
    .send({ username: user, password: 'correct horse battery staple' });
  expect(res.status).toBe(200);
  return agent;
}

async function start(body = { client: 'mieweb-cli@ssh-server' }) {
  const res = await request(app).post(BASE).set(...remote).send(body);
  expect(res.status).toBe(200);
  return res.body.data;
}

function poll(device, value = device.device_code) {
  return request(app).post(`${BASE}/token`).set(...remote).send({ device_code: value });
}

function cancel(device) {
  return request(app).post(`${BASE}/cancel`).set(...remote).send({ device_code: device.device_code });
}

async function form(agent, device) {
  const res = await agent.get(BASE).query({ user_code: device.user_code }).set(...remote);
  expect(res.status).toBe(200);
  return { res, body: {
    _csrf: field(res.text, '_csrf'),
    user_code: device.user_code,
    nonce: field(res.text, 'nonce'),
    confirm: 'yes',
    decision: 'approve',
  } };
}

function submit(agent, body) {
  return agent.post(BASE).set(...remote).type('form').send(body);
}

async function approve(agent, device) {
  const shown = await form(agent, device);
  const result = await submit(agent, shown.body);
  expect(result.status).toBe(200);
  expect(result.text).toContain('CLI access approved');
  return shown;
}

beforeAll(async () => {
  await resetDb();
  app = buildApp();
  await createUser({ uid: 'firstadmin' });
  alice = await createUser({ uid: 'alice' });
  bob = await createUser({ uid: 'bob' });
});

beforeEach(() => {
  remote = ['X-Forwarded-For', `203.0.113.${ipSequence++}`];
  const now = Date.now();
  let offset = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => now + offset);
  advance = (milliseconds) => { offset += milliseconds; };
});

afterEach(() => jest.restoreAllMocks());
afterAll(closeDb);

describe('device authorization start and browser confirmation', () => {
  test('returns separate short and private credentials and a Manager verification URL', async () => {
    const device = await start();
    expect(device.device_code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(device.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ2-9]{4}-[BCDFGHJKLMNPQRSTVWXZ2-9]{4}$/);
    expect(device.expires_in).toBe(300);
    expect(device.interval).toBe(5);
    const simple = new URL(device.verification_uri);
    const complete = new URL(device.verification_uri_complete);
    expect(simple.pathname).toBe(BASE);
    expect(simple.search).toBe('');
    expect(complete.origin).toBe(simple.origin);
    expect([...complete.searchParams]).toEqual([['user_code', device.user_code]]);
    expect(device.verification_uri_complete).not.toContain(device.device_code);
    expect(device.verification_uri_complete).not.toContain('/callback');
  });

  test.each(['manager.example.test', 'manager.example.test:8443'])(
    'derives verification URLs from HTTPS authority %s and mounted base path', async (authority) => {
      const express = require('express');
      const prefixed = express();
      prefixed.use('/manager', app);
      const res = await request(prefixed).post(`/manager${BASE}`)
        .set(...remote).set('Host', authority).set('X-Forwarded-Proto', 'https').send({});
      expect(res.status).toBe(200);
      expect(res.body.data.verification_uri).toBe(`https://${authority}/manager${BASE}`);
      const complete = new URL(res.body.data.verification_uri_complete);
      expect(complete.origin).toBe(`https://${authority}`);
      expect(complete.pathname).toBe(`/manager${BASE}`);
      expect(complete.searchParams.get('user_code')).toBe(res.body.data.user_code);
    });

  test('normalizes the browser user code and preserves only validated parameters through sign-in', async () => {
    const device = await start();
    const res = await request(app).get(BASE).set(...remote)
      .query({ user_code: device.user_code.toLowerCase().replace('-', ' '), device_code: device.device_code, junk: 'ignored' });
    expect(res.status).toBe(302);
    const target = new URL(res.headers.location, 'http://manager.test');
    expect(target.pathname).toBe('/login');
    expect(target.searchParams.get('redirect')).toBe(`${BASE}?user_code=${device.user_code}`);
    expect(res.headers.location).not.toContain(device.device_code);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test('preserves the verification request through OIDC sign-in under a mounted base path', async () => {
    const device = await start();
    const express = require('express');
    const prefixed = express();
    prefixed.use('/manager', app);
    const names = ['OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'];
    const old = names.map((name) => process.env[name]);
    process.env.OIDC_ISSUER_URL = 'https://idp.example.test';
    process.env.OIDC_CLIENT_ID = 'test-client';
    process.env.OIDC_CLIENT_SECRET = 'test-client-secret';
    try {
      const res = await request(prefixed).get(`/manager${BASE}`).set(...remote)
        .query({ user_code: device.user_code, junk: 'discard' });
      expect(res.status).toBe(302);
      const target = new URL(res.headers.location, 'http://manager.test');
      expect(target.pathname).toBe('/manager/api/v1/auth/oidc/login');
      expect(target.searchParams.get('redirect')).toBe(`/manager${BASE}?user_code=${device.user_code}`);
    } finally {
      names.forEach((name, index) => {
        if (old[index] === undefined) delete process.env[name];
        else process.env[name] = old[index];
      });
    }
  });

  test('supports entering the code manually and rejects invalid code shapes', async () => {
    const phone = await login();
    const entry = await phone.get(BASE).set(...remote);
    expect(entry.status).toBe(200);
    expect(entry.text).toContain('name="user_code"');
    expect(entry.text).toContain('Enter the verification code');
    for (const code of ['short', '<script>', ['BCDF-GHJK', 'BCDF-GHJK']]) {
      const invalid = await phone.get(BASE).set(...remote).query({ user_code: code });
      expect(invalid.status).toBe(400);
      expect(invalid.headers.location).toBeUndefined();
    }
  });

  test('shows the matching code, client and account without exposing the private credential or minting a key', async () => {
    const device = await start();
    const phone = await login();
    const before = await ApiKey.count();
    const { res, body } = await form(phone, device);
    expect(res.text).toContain(device.user_code);
    expect(res.text).toContain('mieweb-cli@ssh-server');
    expect(res.text).toContain('alice');
    expect(res.text).toContain('Manager:');
    expect(res.text).toContain('This code matches the code in my terminal.');
    expect(res.text).toContain('name="confirm" value="yes" required');
    expect(res.text).toContain('name="decision" value="deny" formnovalidate');
    expect(res.text).not.toContain(device.device_code);
    expect(body.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.headers['content-security-policy']).toContain("form-action 'self'");
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(await ApiKey.count()).toBe(before);
  });

  test('requires both CSRF and explicit comparison; failed comparison can be corrected', async () => {
    const device = await start();
    const phone = await login();
    const { body } = await form(phone, device);
    const missingCsrf = await submit(phone, { ...body, _csrf: '' });
    expect(missingCsrf.status).toBe(403);
    for (const confirm of ['', 'no', ['yes', 'yes']]) {
      const missingMatch = await submit(phone, { ...body, confirm });
      expect(missingMatch.status).toBe(400);
      expect(missingMatch.text).toContain('confirm that they match');
    }
    expect((await submit(phone, body)).status).toBe(200);
  });

  test('a browser nonce is bound to its session, account and request; replay cannot reapprove', async () => {
    const device = await start();
    const other = await start();
    const phone = await login();
    const otherPhone = await login('bob');
    const shown = await form(phone, device);
    const otherShown = await form(otherPhone, other);
    expect((await submit(otherPhone, { ...shown.body, _csrf: otherShown.body._csrf })).status).toBe(400);
    expect((await submit(phone, { ...shown.body, user_code: other.user_code })).status).toBe(400);
    expect((await submit(phone, shown.body)).status).toBe(200);
    expect((await submit(phone, shown.body)).status).toBe(400);
    advance(5000);
    const tok = await poll(device);
    expect(tok.body.data.user).toBe('alice');
    expect((await poll(other)).body.error.code).toBe('authorization_pending');
  });

  test('multiple phone tabs can approve independent CLI requests without replacing one another', async () => {
    const first = await start();
    const second = await start();
    expect(first.user_code).not.toBe(second.user_code);
    expect(first.device_code).not.toBe(second.device_code);
    const phone = await login();
    const form1 = await form(phone, first);
    const form2 = await form(phone, second);
    expect((await submit(phone, form2.body)).status).toBe(200);
    expect((await submit(phone, form1.body)).status).toBe(200);
    advance(5000);
    expect((await poll(first)).status).toBe(200);
    expect((await poll(second)).status).toBe(200);
  });

  test('a Bearer key cannot approve another CLI login', async () => {
    const device = await start();
    const { plainKey } = await createApiKey(alice);
    const res = await request(app).post(BASE).set(...remote).set(...bearer(plainKey))
      .type('form').send({ user_code: device.user_code, confirm: 'yes', decision: 'approve' });
    expect(res.status).toBe(401);
  });
});

describe('device credential redemption', () => {
  test('the separate phone authorizes, then the CLI alone receives one usable key', async () => {
    const device = await start();
    const phone = await login();
    const before = await ApiKey.count({ where: { uidNumber: alice.uidNumber } });
    advance(5000);
    expect((await poll(device)).body.error.code).toBe('authorization_pending');
    const { body } = await approve(phone, device);
    expect(await ApiKey.count({ where: { uidNumber: alice.uidNumber } })).toBe(before);
    expect((await submit(phone, body)).status).toBe(400);
    advance(5000);
    const token = await poll(device);
    expect(token.status).toBe(200);
    expect(token.body.data.user).toBe('alice');
    const row = await ApiKey.findByPk(token.body.data.id);
    expect(row.uidNumber).toBe(alice.uidNumber);
    expect(row.description).toMatch(/^mieweb-cli@ssh-server \(CLI login/);
    const session = await request(app).get('/api/v1/session').set(...bearer(token.body.data.key));
    expect(session.body.data.user).toBe('alice');
    expect(token.headers['cache-control']).toBe('no-store');
    expect((await poll(device)).body.error.code).toBe('invalid_grant');
    expect(await ApiKey.count({ where: { uidNumber: alice.uidNumber } })).toBe(before + 1);
  });

  test('concurrent redemption issues only one key', async () => {
    const device = await start();
    await approve(await login(), device);
    advance(5000);
    const before = await ApiKey.count();
    const results = await Promise.all([poll(device), poll(device)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await ApiKey.count()).toBe(before + 1);
  });

  test('private cancellation revokes an issued key if the CLI could not save its response', async () => {
    const device = await start();
    await approve(await login(), device);
    advance(5000);
    const before = await ApiKey.count();
    const token = await poll(device);
    expect(token.status).toBe(200);
    expect(await ApiKey.findByPk(token.body.data.id)).not.toBeNull();
    const cancelled = await Promise.all([cancel(device), cancel(device)]);
    expect(cancelled.map((r) => r.status)).toEqual([200, 200]);
    expect(await ApiKey.findByPk(token.body.data.id)).toBeNull();
    expect(await ApiKey.count()).toBe(before);
    const session = await request(app).get('/api/v1/session').set(...bearer(token.body.data.key));
    expect(session.status).toBe(401);
    expect((await poll(device)).body.error.code).toBe('access_denied');
  });

  test('failed cancellation retains the key id so a subsequent cancellation can retry revocation', async () => {
    const device = await start();
    await approve(await login(), device);
    advance(5000);
    const token = await poll(device);
    expect(token.status).toBe(200);
    jest.spyOn(apiKeys, 'deleteKey').mockRejectedValueOnce(Object.assign(new Error('Temporary key storage failure'), { status: 503 }));
    expect((await cancel(device)).status).toBe(503);
    expect(await ApiKey.findByPk(token.body.data.id)).not.toBeNull();
    expect((await cancel(device)).status).toBe(200);
    expect(await ApiKey.findByPk(token.body.data.id)).toBeNull();
  });

  test('the public user code, unknown credentials and malformed bodies cannot redeem a request', async () => {
    const device = await start();
    await approve(await login(), device);
    const before = await ApiKey.count();
    advance(5000);
    for (const code of [device.user_code, 'x'.repeat(43), '', ['x'.repeat(43)], { code: device.device_code }]) {
      const res = await poll(device, code);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_grant');
    }
    expect(await ApiKey.count()).toBe(before);
    expect((await poll(device)).status).toBe(200);
  });

  test('denied and cancelled requests never issue keys, including cancellation after approval', async () => {
    const denied = await start();
    const cancelled = await start();
    const approved = await start();
    const phone = await login();
    const shown = await form(phone, denied);
    expect((await submit(phone, { ...shown.body, confirm: '', decision: 'deny' })).status).toBe(200);
    await approve(phone, approved);
    const before = await ApiKey.count();
    expect((await cancel(cancelled)).body.data).toEqual({ cancelled: true });
    expect((await cancel(approved)).status).toBe(200);
    expect((await submit(phone, shown.body)).status).toBe(400);
    for (const device of [denied, cancelled, approved]) {
      expect((await poll(device)).body.error.code).toBe('access_denied');
    }
    expect(await ApiKey.count()).toBe(before);
  });

  test('expiry invalidates approval pages and unclaimed requests without minting keys', async () => {
    const pending = await start();
    const approved = await start();
    const phone = await login();
    const shown = await form(phone, pending);
    await approve(phone, approved);
    const before = await ApiKey.count();
    advance(300_000);
    expect((await submit(phone, shown.body)).status).toBe(400);
    expect((await phone.get(BASE).set(...remote).query({ user_code: pending.user_code })).status).toBe(400);
    expect((await poll(pending)).body.error.code).toBe('expired_token');
    expect((await poll(approved)).body.error.code).toBe('expired_token');
    expect(await ApiKey.count()).toBe(before);
  });

  test('cancellation while redemption is creating a key revokes it before returning a credential', async () => {
    const device = await start();
    await approve(await login(), device);
    advance(5000);
    const realCreate = apiKeys.createKey;
    let release;
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    jest.spyOn(apiKeys, 'createKey').mockImplementation(async (...args) => {
      started();
      await gate;
      return realCreate(...args);
    });
    const before = await ApiKey.count();
    const tokenPromise = poll(device).then((res) => res);
    await startedPromise;
    expect((await cancel(device)).status).toBe(200);
    release();
    expect((await tokenPromise).body.error.code).toBe('access_denied');
    expect(await ApiKey.count()).toBe(before);
  });

  test('enforces the polling interval and increases it by five seconds after slow_down', async () => {
    const device = await start();
    const early = await poll(device);
    expect(early.body.error.code).toBe('slow_down');
    expect(early.headers['retry-after']).toBe('10');
    advance(10_000);
    expect((await poll(device)).body.error.code).toBe('authorization_pending');
    advance(9000);
    const tooSoon = await poll(device);
    expect(tooSoon.body.error.code).toBe('slow_down');
    expect(tooSoon.headers['retry-after']).toBe('15');
    advance(15_000);
    expect((await poll(device)).body.error.code).toBe('authorization_pending');
  });
});

describe('request and lookup rate limits', () => {
  test('rate limits request creation and resets the budget after the window', async () => {
    for (let i = 0; i < 10; i += 1) await start();
    const limited = await request(app).post(BASE).set(...remote).send({});
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('rate_limited');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    advance(60_000);
    expect((await request(app).post(BASE).set(...remote).send({})).status).toBe(200);
  });

  test('rate limits browser user-code guessing', async () => {
    const phone = await login();
    for (let i = 0; i < 30; i += 1) {
      expect((await phone.get(BASE).set(...remote).query({ user_code: 'BCDF-GHJK' })).status).toBe(400);
    }
    const limited = await phone.get(BASE).set(...remote).query({ user_code: 'BCDF-GHJK' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('rate_limited');
  });

  test('rate limits guesses of private device credentials', async () => {
    for (let i = 0; i < 60; i += 1) {
      expect((await poll({}, 'x'.repeat(43))).body.error.code).toBe('invalid_grant');
    }
    const limited = await poll({}, 'x'.repeat(43));
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('rate_limited');
  });

  test('rejects malformed client labels and oversized device endpoint bodies', async () => {
    for (const client of ['<script>', 'x'.repeat(65), ['cli'], 42]) {
      const res = await request(app).post(BASE).set(...remote).send({ client });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_request');
    }
    for (const path of [BASE, `${BASE}/token`, `${BASE}/cancel`]) {
      const res = await request(app).post(path).set(...remote).send({ device_code: 'x'.repeat(8 * 1024) });
      expect(res.status).toBe(413);
    }
  });

  test('CLI JSON routes reject browser-origin requests without bypassing browser consent', async () => {
    for (const path of [BASE, `${BASE}/token`, `${BASE}/cancel`]) {
      const res = await request(app).post(path).set(...remote).set('Origin', 'https://attacker.example.test').send({});
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });
});
