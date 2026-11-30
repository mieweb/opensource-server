import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server } from 'node:net';

// Run after installing both packages/os-cloud-provider and create-a-container.
// This uses a real Manager with an isolated SQLite database and a separate
// cookie-authenticated browser; no external Manager or phone is required.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'mieweb-device-e2e-'));
process.env.NODE_ENV = 'test';
process.env.DATABASE_DIALECT = 'sqlite';
process.env.SQLITE_STORAGE = join(temporary, 'manager.sqlite');
process.env.LOG_LEVEL = 'error';
const require = createRequire(join(root, 'create-a-container/package.json'));
const request = require('supertest');
const { resetDb, closeDb, createUser } = require(join(root, 'create-a-container/tests/helpers/db.js'));
const { buildApp } = require(join(root, 'create-a-container/tests/helpers/app.js'));
const { ApiKey } = require(join(root, 'create-a-container/models/index.js'));
const { createProvider } = await import(pathToFileURL(join(root, 'packages/os-cloud-provider/src/index.ts')));
const remote = ['X-Forwarded-For', '203.0.113.91'];
const field = (html, name) => {
  const value = html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
  assert(value, `Missing browser field ${name}`);
  return value;
};
let server;
const originalListen = Server.prototype.listen;
try {
  await resetDb();
  await createUser({ uid: 'firstadmin' });
  const alice = await createUser({ uid: 'alice' });
  const app = buildApp();
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const manager = `http://127.0.0.1:${server.address().port}`;
  const phone = request.agent(server);
  const csrf = await phone.get('/api/v1/csrf-token').set(...remote);
  const signedIn = await phone.post('/api/v1/auth/login').set(...remote)
    .set('X-CSRF-Token', csrf.body.data.csrfToken)
    .send({ username: 'alice', password: 'correct horse battery staple' });
  assert.equal(signedIn.status, 200);
  const logs = [];
  let phoneReady;
  let phoneHtml;
  let code;
  let secret;
  let approved = false;
  let polls = 0;
  const transport = async (input, init) => {
    const response = await fetch(input, init);
    const path = new URL(input.url).pathname;
    if (path === '/api/v1/auth/cli/device') {
      secret = (await response.clone().json()).data.device_code;
    }
    if (path === '/api/v1/auth/cli/device/token') {
      polls++;
      const result = await response.clone().json();
      if (result.error?.code === 'authorization_pending' && !approved) {
        await phoneReady;
        assert.equal(await ApiKey.count({ where: { uidNumber: alice.uidNumber } }), 0);
        const consent = await phone.post('/api/v1/auth/cli/device').set(...remote).type('form').send({
          _csrf: field(phoneHtml, '_csrf'), nonce: field(phoneHtml, 'nonce'), user_code: code,
          confirm: 'yes', decision: 'approve',
        });
        assert.equal(consent.status, 200);
        assert.equal(consent.headers.location, undefined, 'Approval must not redirect to localhost');
        assert.match(consent.text, /return to your terminal/);
        assert(!consent.text.includes(secret));
        assert.equal(await ApiKey.count({ where: { uidNumber: alice.uidNumber } }), 0);
        approved = true;
      }
    }
    return response;
  };
  const provider = createProvider({
    HOME: temporary, MIEWEB_OS_URL: manager, MIEWEB_OS_CREDENTIALS: join(temporary, 'credentials.json'),
  }, {
    fetch: transport,
    login: { openBrowser: url => {
      const target = new URL(url);
      assert.equal(target.origin, manager);
      assert.equal(target.pathname, '/api/v1/auth/cli/device');
      assert.equal(target.searchParams.has('port'), false);
      code = target.searchParams.get('user_code');
      phoneReady = (async () => {
        const page = await phone.get(target.pathname + target.search).set(...remote);
        assert.equal(page.status, 200);
        phoneHtml = page.text;
        assert(phoneHtml.includes(code));
        assert(phoneHtml.includes('This code matches the code in my terminal.'));
        assert(!phoneHtml.includes(secret));
      })();
    } },
  });
  const ctx = {
    root: temporary, target: 'mieweb', manifest: {}, targetConfig: {}, argv: [],
    signal: new AbortController().signal,
    logger: { info: value => logs.push(value), warn: value => logs.push(value), error: value => logs.push(value) },
  };
  // The only listener belongs to Manager; fail if the CLI creates another.
  Server.prototype.listen = function () { throw new Error('Login attempted to open a local listener'); };
  await provider.login(ctx);
  Server.prototype.listen = originalListen;
  assert(approved);
  assert.equal(polls, 2, 'Exercise pending then approved through the real Manager');
  assert(logs.some(line => line.includes(code)));
  assert(!logs.some(line => line.includes(secret)));
  const stored = JSON.parse(await readFile(join(temporary, 'credentials.json'), 'utf8'));
  assert.equal(stored.instances[manager].user, 'alice');
  assert.equal(await ApiKey.count({ where: { uidNumber: alice.uidNumber } }), 1);
  assert.equal((await provider.whoami(ctx)).account, 'alice');
  await provider.logout(ctx);
  assert.equal(await ApiKey.count({ where: { uidNumber: alice.uidNumber } }), 0);
  console.log('PASS: real Manager + provider, separate browser session, matching codes, pending/approval, no CLI listener, key save/whoami/logout');
} finally {
  Server.prototype.listen = originalListen;
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  await closeDb();
  await rm(temporary, { recursive: true, force: true });
}
