import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server } from 'node:net';

// Run after installing both packages/os-cloud-provider and create-a-container.
// `mieweb login` against a real Manager (isolated SQLite database): the OAuth
// device flow, with the browser part done by a separate cookie-authenticated
// session through the Manager's real pages (type the code, consent). No
// external Manager or phone is required.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'mieweb-device-e2e-'));
process.env.NODE_ENV = 'test';
process.env.DATABASE_DIALECT = 'sqlite';
process.env.SQLITE_STORAGE = join(temporary, 'manager.sqlite');
process.env.LOG_LEVEL = 'error';
process.env.OPENSOURCE_SERVER_OAUTH_METADATA_DIRECTORY = join(root, 'create-a-container/contrib/oauth-metadata.d');
const require = createRequire(join(root, 'create-a-container/package.json'));
const request = require('supertest');
const { resetDb, closeDb, createUser } = require(join(root, 'create-a-container/tests/helpers/db.js'));
const { buildApp } = require(join(root, 'create-a-container/tests/helpers/app.js'));
const { logIn } = require(join(root, 'create-a-container/tests/helpers/session.js'));
const { enterCode, decide } = require(join(root, 'create-a-container/tests/helpers/oauth.js'));
const { ApiKey, OAuthPayload } = require(join(root, 'create-a-container/models/index.js'));
const { createProvider } = await import(pathToFileURL(join(root, 'packages/os-cloud-provider/src/index.ts')));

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
  const phone = request.agent(manager);
  await logIn(phone, 'alice');

  const logs = [];
  let verification;
  let code;
  let secret;
  let approved = false;
  let polls = 0;
  const grants = () => OAuthPayload.count({ where: { model: 'Grant', accountId: 'alice' } });

  // The phone approves when the CLI is first told to wait.
  async function approve() {
    const page = await phone.get(new URL(verification).pathname);
    assert.equal(page.status, 200);
    assert(!page.text.includes(code), 'The page has no code in it: the user types it');
    const consent = await enterCode(phone, manager, verification, code);
    assert.equal(consent.status, 200);
    assert.match(consent.text, /<strong>mieweb CLI<\/strong> wants access to your account/);
    assert(!consent.text.includes(secret));
    assert.equal(await grants(), 0);
    const done = await decide(phone, manager, consent);
    assert.equal(done.status, 200);
    assert.match(done.text, /return to your device/);
    assert(!done.text.includes(secret));
    approved = true;
  }

  const transport = async (input, init) => {
    const response = await fetch(input, init);
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path === '/oauth/device/auth') secret = (await response.clone().json()).device_code;
    if (path === '/oauth/token' && String(init?.body ?? '').includes('device_code')) {
      polls++;
      const result = await response.clone().json();
      if (result.error === 'authorization_pending' && !approved) await approve();
    }
    return response;
  };
  const provider = createProvider({
    HOME: temporary, MIEWEB_OS_URL: manager, MIEWEB_OS_CREDENTIALS: join(temporary, 'credentials.json'),
  }, {
    fetch: transport,
    login: { openBrowser: (url, userCode) => {
      assert.equal(url, `${manager}/oauth/device`, 'The browser opens the plain code page');
      verification = url;
      code = userCode;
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
  const stored = JSON.parse(await readFile(join(temporary, 'credentials.json'), 'utf8')).instances[manager];
  assert.equal(stored.user, 'alice');
  assert.equal(typeof stored.refreshToken, 'string');
  assert.equal(stored.tokenEndpoint, `${manager}/oauth/token`);
  assert.equal(await ApiKey.count({ where: { uidNumber: alice.uidNumber } }), 0, 'No API key is created');
  assert.equal(await grants(), 1, 'The login is listed under Authorized apps');
  assert.equal((await provider.whoami(ctx)).account, 'alice');
  await provider.logout(ctx);
  assert.equal(await grants(), 0, 'Logout ends the login on the Manager');
  const after = await request(manager).get('/api/v1/session').set('Authorization', `Bearer ${stored.accessToken}`);
  assert.equal(after.status, 401);
  console.log('PASS: real Manager + provider, OAuth device flow, separate browser session, typed code, pending/approval, no CLI listener, token save/whoami/logout');
} finally {
  Server.prototype.listen = originalListen;
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  await closeDb();
  await rm(temporary, { recursive: true, force: true });
}
