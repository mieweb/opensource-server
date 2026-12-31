/**
 * Pre-registered clients (preregistered-clients.js): metadata documents an
 * administrator puts in the oauth-metadata.d directory. The loader's rules,
 * then the real app with a directory of its own: the clients work without the
 * manager fetching anything (an air-gapped manager).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { loadPreregisteredClients, documentProblem } = require('../preregistered-clients');
const { buildApp } = require('../../../tests/helpers/app');
const { listenApp, close } = require('../../../tests/helpers/listen');
const { resetDb, closeDb, createUser } = require('../../../tests/helpers/db');
const { REMOTE, loggedInAgent } = require('../../../tests/helpers/session');
const { DEVICE_CODE_GRANT, pkcePair, startAuthorization, startDevice } = require('../../../tests/helpers/oauth');

// The provider's realm (see tests/oidc-provider-native.js), where it fetches.
const { mainGlobal } = process.getBuiltinModule('module').createRequire(__filename)('../../../tests/main-realm.js');

const SHIPPED = path.join(__dirname, '../../../contrib/oauth-metadata.d');
const CLI = JSON.parse(fs.readFileSync(path.join(SHIPPED, 'mieweb-cli.json'), 'utf8'));

// A copy of VS Code's published document, as an air-gapped admin would add it.
const VSCODE = {
  client_id: 'https://vscode.dev/oauth/client-metadata.json',
  client_name: 'Visual Studio Code',
  application_type: 'native',
  grant_types: ['authorization_code', 'refresh_token', DEVICE_CODE_GRANT],
  response_types: ['code'],
  redirect_uris: ['http://127.0.0.1:33418/', 'https://vscode.dev/redirect'],
  token_endpoint_auth_method: 'none',
};
// A third-party CLI using only the device flow, which a fetched document can't do yet.
const OTHER_CLI = {
  client_id: 'https://tools.example.com/oauth/other-cli.json',
  client_name: 'Other CLI',
  grant_types: [DEVICE_CODE_GRANT, 'refresh_token'],
  response_types: [],
  redirect_uris: [],
  token_endpoint_auth_method: 'none',
};

function directoryWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-metadata-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

describe('loading pre-registered clients', () => {
  let warn;
  beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => warn.mockRestore());
  const warnings = () => warn.mock.calls.map((c) => c[0]);

  test('the shipped mieweb-cli.json is valid', () => {
    expect(documentProblem(CLI)).toBeNull();
    expect(loadPreregisteredClients(SHIPPED)).toEqual([CLI]);
    expect(warn).not.toHaveBeenCalled();
  });

  test('valid documents load in file name order; other files are ignored', () => {
    const dir = directoryWith({ 'b.json': OTHER_CLI, 'a.json': VSCODE, 'README.txt': 'not a client' });
    expect(loadPreregisteredClients(dir).map((c) => c.client_id)).toEqual([VSCODE.client_id, OTHER_CLI.client_id]);
  });

  test.each([
    ['not JSON', '{', /JSON|Unexpected/],
    ['not an object', '[]', /not a JSON object/],
    ['a client_id that is not an https URL', { ...OTHER_CLI, client_id: 'my-cli' }, /https URL/],
    ['an http client_id', { ...OTHER_CLI, client_id: 'http://tools.example.com/x.json' }, /https URL/],
    ['a secret', { ...OTHER_CLI, client_secret: 's3cret' }, /public client/],
    ['a secret auth method', { ...OTHER_CLI, token_endpoint_auth_method: 'client_secret_basic' }, /public client/],
    ['the client_credentials grant', { ...OTHER_CLI, grant_types: ['client_credentials'] }, /grant_type "client_credentials"/],
    ['only client_credentials (code flow by default)', { client_id: 'https://ci.example.com/bot.json', grant_types: ['client_credentials'] }, /grant_type "client_credentials"/],
    ['a redirect outside our policy', { ...VSCODE, redirect_uris: ['http://evil.example/cb'] }, /redirect_uri .* loopback/],
    ['the code flow without redirect URIs', { ...VSCODE, redirect_uris: [] }, /needs redirect_uris/],
    ['code without the authorization_code grant', { ...VSCODE, grant_types: [DEVICE_CODE_GRANT] }, /declared together/],
    ['a response type other than code', { ...VSCODE, response_types: ['token'] }, /only response type/],
  ])('a file with %s is skipped with a warning; the others still load', (what, content, message) => {
    const dir = directoryWith({ 'bad.json': content, 'good.json': OTHER_CLI });
    expect(loadPreregisteredClients(dir)).toEqual([OTHER_CLI]);
    expect(warnings()).toEqual([expect.stringMatching(message)]);
    expect(warnings()[0]).toContain(path.join(dir, 'bad.json'));
  });

  test('a client_id already in another file is skipped', () => {
    const dir = directoryWith({ 'a.json': OTHER_CLI, 'b.json': { ...OTHER_CLI, client_name: 'Impostor' } });
    expect(loadPreregisteredClients(dir)).toEqual([OTHER_CLI]);
    expect(warnings()).toEqual([expect.stringContaining('already in another file')]);
  });

  test('a missing directory means no pre-registered clients, with a warning', () => {
    expect(loadPreregisteredClients(path.join(os.tmpdir(), 'no-such-oauth-metadata.d'))).toEqual([]);
    expect(warnings()).toEqual([expect.stringContaining('mieweb login needs mieweb-cli.json')]);
  });
});

describe('pre-registered clients in the app', () => {
  let server;
  let base;
  let fetchSpy;
  const previous = process.env.OPENSOURCE_SERVER_OAUTH_METADATA_DIRECTORY;

  beforeAll(async () => {
    process.env.OPENSOURCE_SERVER_OAUTH_METADATA_DIRECTORY = directoryWith({
      'mieweb-cli.json': CLI, 'vscode.json': VSCODE, 'other-cli.json': OTHER_CLI,
    });
    await resetDb();
    ({ server, base } = await listenApp(buildApp()));
    await createUser({ uid: 'firstadmin' });
    await createUser({ uid: 'alice' });
  });
  beforeEach(() => { fetchSpy = jest.spyOn(mainGlobal, 'fetch'); });
  afterEach(() => {
    // Never fetched: these work on an air-gapped manager.
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  afterAll(async () => {
    process.env.OPENSOURCE_SERVER_OAUTH_METADATA_DIRECTORY = previous;
    await close(server);
    await closeDb();
  });

  test("a copy of VS Code's document: consent shows its name and client ID", async () => {
    const agent = await loggedInAgent(base, 'alice');
    const page = await startAuthorization(agent, base, VSCODE, {
      challenge: pkcePair().challenge, redirectUri: 'http://127.0.0.1:33418/',
    });
    expect(page.status).toBe(200);
    expect(page.text).toContain(`<h1 class="request"><strong>Visual Studio Code</strong> wants access to your account on <strong>${new URL(base).host}</strong></h1>`);
    expect(page.text).toContain(`<p class="client-id">${VSCODE.client_id}</p>`);
  });

  test('a device-only third-party CLI can start the device flow', async () => {
    const res = await startDevice(base, { client_id: OTHER_CLI.client_id });
    expect(res.status).toBe(200);
    expect(res.body.user_code).toEqual(expect.any(String));
  });

  test('mieweb login still works from the same directory', async () => {
    expect((await startDevice(base)).status).toBe(200);
  });

  test('a document not in the directory is not pre-registered', async () => {
    fetchSpy.mockRestore();
    const stub = jest.spyOn(mainGlobal, 'fetch').mockResolvedValue(new mainGlobal.Response('nope', { status: 404 }));
    const res = await request(base).post('/oauth/device/auth').set(...REMOTE).type('form')
      .send({ client_id: 'https://tools.example.com/oauth/unlisted.json' });
    expect(res.body.error).toBe('invalid_client');
    expect(stub).toHaveBeenCalled();
    stub.mockRestore();
    fetchSpy = jest.spyOn(mainGlobal, 'fetch');
  });
});
