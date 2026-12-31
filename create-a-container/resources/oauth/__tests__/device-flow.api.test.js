/**
 * The OAuth device authorization grant (RFC 8628) through the real app, as
 * `mieweb login` (a static client under its metadata document's URL) and
 * third-party CLIs (Client ID Metadata Document clients) use it. The browser part follows the pages a user sees: type the
 * code -> (sign in) -> consent -> done, while the device side polls
 * /oauth/token.
 *
 * Polls closer together than the interval get slow_down, so the tests move
 * the clock forward before each poll (both realms: the provider runs in
 * Node's main realm, see tests/oidc-provider-native.js).
 *
 * The device endpoints are rate limited per IP, so each test sends from its
 * own address (REMOTE is the X-Forwarded-For every helper sets).
 */

const request = require('supertest');
const { buildApp } = require('../../../tests/helpers/app');
const { listenApp, close } = require('../../../tests/helpers/listen');
const { resetDb, closeDb, createUser } = require('../../../tests/helpers/db');
const { REMOTE, logIn, loggedInAgent } = require('../../../tests/helpers/session');
const {
  CLI_CLIENT_ID, DEVICE_CODE_GRANT, metadataClient, deviceClient, follow, decide, startDevice, pollDevice, enterCode,
} = require('../../../tests/helpers/oauth');
const { OAuthPayload } = require('../../../models');
const CLI_CLIENT = require('../../../contrib/oauth-metadata.d/mieweb-cli.json');
const PUBLISHED_CLI_DOCUMENT = require('../../../../mie-opensource-landing/docs/oauth/mieweb-cli.json');

// The provider's realm (see tests/oidc-provider-native.js); a Jest require
// would give this realm's copy.
const { mainGlobal } = process.getBuiltinModule('module').createRequire(__filename)('../../../tests/main-realm.js');

let offsetMs = 0;
function useClock() {
  const realNow = Date.now.bind(Date);
  const mainNow = mainGlobal.Date.now.bind(mainGlobal.Date);
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
  if (mainGlobal.Date !== Date) jest.spyOn(mainGlobal.Date, 'now').mockImplementation(() => mainNow() + offsetMs);
}
/** Let the polling interval pass. */
const tick = (seconds = 6) => { offsetMs += seconds * 1000; };

describe('OAuth device flow', () => {
  let server;
  let base;

  beforeAll(async () => {
    await resetDb();
    ({ server, base } = await listenApp(buildApp()));
    await createUser({ uid: 'firstadmin' });
    await createUser({ uid: 'alice' });
    await createUser({ uid: 'bob' });
    useClock();
  });

  const defaultIp = REMOTE[1];
  let ipCounter = 0;
  beforeEach(() => {
    ipCounter += 1;
    REMOTE[1] = `198.51.100.${ipCounter}`;
  });

  afterAll(async () => {
    REMOTE[1] = defaultIp;
    jest.restoreAllMocks();
    await close(server);
    await closeDb();
  });

  /** Start a device authorization; returns its response body. */
  async function start(body) {
    const res = await startDevice(base, body);
    expect(res.status).toBe(200);
    return res.body;
  }

  /** Poll once after the interval. */
  async function poll(deviceCode, body) {
    tick();
    return pollDevice(base, deviceCode, body);
  }

  /** A signed-in browser types the code and lands on the consent page. */
  async function toConsent(agent, auth) {
    const consent = await enterCode(agent, base, auth.verification_uri, auth.user_code);
    if (consent instanceof URL || consent.status !== 200) {
      throw new Error(`consent: ${consent instanceof URL ? consent.href : `${consent.status} ${consent.text}`}`);
    }
    return consent;
  }

  /** Approve on the consent page; returns the final (success) page. */
  async function approve(agent, consent) {
    const done = await decide(agent, base, consent);
    expect(done.status).toBe(200);
    return done;
  }

  const sessionUser = async (accessToken) => (await request(base).get('/api/v1/session')
    .set('Authorization', `Bearer ${accessToken}`)).body.data?.user;

  describe('device authorization', () => {
    test('discovery advertises the device endpoint and grant', async () => {
      const res = await request(base).get('/.well-known/oauth-authorization-server');
      expect(res.body.device_authorization_endpoint).toBe(`${base}/oauth/device/auth`);
      expect(res.body.grant_types_supported).toContain(DEVICE_CODE_GRANT);
    });

    test('mieweb login gets a device code, a short user code and the verification page', async () => {
      const fetchSpy = jest.spyOn(mainGlobal, 'fetch');
      const auth = await start();
      // Shipped with the manager, so air-gapped installs work: never fetched.
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
      expect(auth).toMatchObject({
        device_code: expect.any(String),
        user_code: expect.stringMatching(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/),
        verification_uri: `${base}/oauth/device`,
        expires_in: 600,
      });
    });

    test('the device code is stored hashed; the user code is indexed', async () => {
      const auth = await start();
      const rows = await OAuthPayload.findAll({ where: { model: 'DeviceCode' } });
      expect(JSON.stringify(rows.map((r) => [r.id, r.payload]))).not.toContain(auth.device_code);
      expect(rows.some((r) => r.userCode === auth.user_code.replace('-', ''))).toBe(true);
    });

    test('an unknown client is refused', async () => {
      const res = await startDevice(base, { client_id: 'nope' });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_client');
    });

    test('a metadata document for the code flow only may not use the device grant', async () => {
      const client = await metadataClient();
      const res = await startDevice(base, { client_id: client.client_id });
      expect(res.status).toBe(400);
      expect(res.body.error_description).toContain('device_code is not allowed for this client');
    });

    test("no scope means full_access; any scope we don't grant is refused on the spot", async () => {
      expect((await startDevice(base, { scope: '' })).status).toBe(200);
      for (const scope of ['openid', 'full_access containers:read']) {
        const res = await startDevice(base, { scope });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_scope');
      }
    });
  });

  describe('third-party clients', () => {
    test('the published mieweb login document is the one the manager ships', () => {
      expect(PUBLISHED_CLI_DOCUMENT).toEqual(CLI_CLIENT);
    });

    test('a device flow metadata document signs a user in', async () => {
      const client = await deviceClient();
      const auth = await start({ client_id: client.client_id });
      const agent = await loggedInAgent(base, 'alice');
      const consent = await toConsent(agent, auth);
      expect(consent.text).toContain(`<h1 class="request"><strong>Other CLI</strong> wants access to your account on <strong>${new URL(base).host}</strong></h1>`);
      expect(consent.text).toContain(`<p class="client-id">${client.client_id}</p>`);
      await approve(agent, consent);

      const tokens = await poll(auth.device_code, { client_id: client.client_id });
      expect(tokens.status).toBe(200);
      expect(tokens.body.refresh_token).toEqual(expect.any(String));
      expect(await sessionUser(tokens.body.access_token)).toBe('alice');

      const grants = await agent.get('/api/v1/oauth-grants').set(...REMOTE);
      expect(grants.body.data).toEqual(expect.arrayContaining([expect.objectContaining({
        clientId: client.client_id, clientName: 'Other CLI', redirectHosts: ['http://127.0.0.1:33418'],
      })]));
    });

    test('a device-only document is refused until CIMD #131: it needs a response type (draft-03 §6)', async () => {
      const client = await deviceClient({ grant_types: [DEVICE_CODE_GRANT, 'refresh_token'], response_types: [], redirect_uris: [] });
      const res = await startDevice(base, { client_id: client.client_id });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: 'invalid_client', error_description: 'response_types has no values supported by this authorization server',
      });
    });
  });

  describe('polling', () => {
    test('authorization_pending until approved; polling faster than the interval gets slow_down', async () => {
      const auth = await start();
      expect((await poll(auth.device_code)).body.error).toBe('authorization_pending');
      const fast = await pollDevice(base, auth.device_code);
      expect(fast.status).toBe(400);
      expect(fast.body.error).toBe('slow_down');
      // The interval grew by 5 s: 6 s is still too soon, 16 s isn't.
      tick(6);
      expect((await pollDevice(base, auth.device_code)).body.error).toBe('slow_down');
      tick(16);
      expect((await pollDevice(base, auth.device_code)).body.error).toBe('authorization_pending');
    });

    test('an unknown device code is invalid_grant', async () => {
      const res = await poll('not-a-device-code');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
    });

    test('an expired device code is expired_token', async () => {
      const auth = await start();
      tick(601);
      expect((await poll(auth.device_code)).body.error).toBe('expired_token');
    });
  });

  describe('browser approval', () => {
    test('signed out: type the code, sign in, consent; the app gets tokens that act as the user', async () => {
      const auth = await start();
      const agent = request.agent(base);

      const entry = await agent.get('/oauth/device').set(...REMOTE);
      expect(entry.status).toBe(200);
      expect(entry.text).toContain('Never enter a code someone sent you');
      expect(entry.headers['content-security-policy']).toContain("default-src 'none'");

      const bounce = await enterCode(agent, base, auth.verification_uri, auth.user_code);
      expect(bounce).toBeInstanceOf(URL);
      expect(bounce.pathname).toBe('/login');
      expect((await poll(auth.device_code)).body.error).toBe('authorization_pending');

      const next = await logIn(agent, 'alice', bounce.searchParams.get('redirect'));
      const consent = await follow(agent, base, await agent.get(next).set(...REMOTE));
      expect(consent.status).toBe(200);
      expect(consent.text).toContain(`<h1 class="request"><strong>mieweb CLI</strong> wants access to your account on <strong>${new URL(base).host}</strong></h1>`);
      expect(consent.text).toContain(`<p class="client-id">${CLI_CLIENT_ID}</p>`);
      expect(consent.text).toContain(`Requested from <code>${REMOTE[1]}</code>.`);
      expect(consent.text).not.toContain('Approving redirects');

      const done = await approve(agent, consent);
      expect(done.text).toContain('signed in as <strong>alice</strong>');

      const tokens = await poll(auth.device_code);
      expect(tokens.status).toBe(200);
      expect(tokens.body).toMatchObject({
        access_token: expect.any(String),
        refresh_token: expect.any(String),
        token_type: 'Bearer',
        scope: 'full_access',
        expires_in: 3600,
      });
      expect(await sessionUser(tokens.body.access_token)).toBe('alice');

      // Refresh (rotating), then revoking the refresh token ends the grant.
      const refreshed = await request(base).post('/oauth/token').set(...REMOTE).type('form').send({
        grant_type: 'refresh_token', client_id: CLI_CLIENT_ID, refresh_token: tokens.body.refresh_token,
      });
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.refresh_token).not.toBe(tokens.body.refresh_token);
      const revoke = await request(base).post('/oauth/revoke').set(...REMOTE).type('form').send({
        client_id: CLI_CLIENT_ID, token: refreshed.body.refresh_token, token_type_hint: 'refresh_token',
      });
      expect(revoke.status).toBe(200);
      const after = await request(base).get('/api/v1/session').set('Authorization', `Bearer ${refreshed.body.access_token}`);
      expect(after.status).toBe(401);
    });

    test('a link with the code filled in is ignored: the user still types it', async () => {
      const auth = await start();
      const agent = await loggedInAgent(base, 'alice');
      const res = await agent.get(`/oauth/device?user_code=${auth.user_code}`).set(...REMOTE);
      expect(res.status).toBe(303);
      expect(res.headers.location).toBe('/oauth/device');
      const page = await agent.get(res.headers.location).set(...REMOTE);
      expect(page.text).not.toContain(auth.user_code);
      expect(page.text).toMatch(/<input[^>]*name="user_code"/);
      expect((await poll(auth.device_code)).body.error).toBe('authorization_pending');
    });

    test('signed in: the grant shows under Authorized apps as the mieweb CLI', async () => {
      const auth = await start();
      const agent = await loggedInAgent(base, 'bob');
      await approve(agent, await toConsent(agent, auth));
      expect((await poll(auth.device_code)).status).toBe(200);

      const grants = await agent.get('/api/v1/oauth-grants').set(...REMOTE);
      expect(grants.status).toBe(200);
      expect(grants.body.data).toEqual(expect.arrayContaining([expect.objectContaining({
        clientId: CLI_CLIENT_ID, clientName: 'mieweb CLI', redirectHosts: [], user: 'bob',
      })]));
    });

    test('a device code is single use; replaying it revokes what it issued', async () => {
      const auth = await start();
      const agent = await loggedInAgent(base, 'alice');
      await approve(agent, await toConsent(agent, auth));
      const tokens = await poll(auth.device_code);
      expect(tokens.status).toBe(200);
      expect((await poll(auth.device_code)).body.error).toBe('invalid_grant');
      const session = await request(base).get('/api/v1/session').set('Authorization', `Bearer ${tokens.body.access_token}`);
      expect(session.status).toBe(401);
    });

    test('Deny on the consent page -> access_denied', async () => {
      const auth = await start();
      const agent = await loggedInAgent(base, 'alice');
      await decide(agent, base, await toConsent(agent, auth), 'deny');
      expect((await poll(auth.device_code)).body.error).toBe('access_denied');
    });

    test('a wrong code shows the code entry page with an error', async () => {
      const agent = await loggedInAgent(base, 'alice');
      const res = await enterCode(agent, base, `${base}/oauth/device`, 'BBBB-CCCC');
      expect(res.text).toContain('That code is wrong or has expired');
      expect(res.text).toContain('name="user_code"');
    });

    test('a used code cannot be entered again', async () => {
      const auth = await start();
      const agent = await loggedInAgent(base, 'alice');
      await approve(agent, await toConsent(agent, auth));
      const res = await enterCode(agent, base, auth.verification_uri, auth.user_code);
      expect(res.text).toContain('already used');
    });

    test('a browser whose provider session belongs to another user fails the request instead of signing the wrong user in', async () => {
      const agent = await loggedInAgent(base, 'alice');
      // Alice signs in a CLI; the provider's own session now remembers her.
      const first = await start();
      await approve(agent, await toConsent(agent, first));

      // Bob signs in to the manager in the same browser and approves another one.
      await agent.post('/api/v1/auth/logout').set(...REMOTE);
      await logIn(agent, 'bob');
      const second = await start();
      const res = await enterCode(agent, base, second.verification_uri, second.user_code);
      expect(res.status).toBe(400);
      expect(res.text).toContain('Start the sign-in again on your device to sign in as bob');
      expect((await poll(second.device_code)).body.error).toBe('access_denied');

      // Starting over works, as bob.
      const third = await start();
      await approve(agent, await toConsent(agent, third));
      expect(await sessionUser((await poll(third.device_code)).body.access_token)).toBe('bob');
    });
  });

  describe('the old CLI login routes are gone', () => {
    // Unknown GETs under /api fall through to Swagger UI's page.
    test.each([
      ['/api/v1/auth/cli/device?user_code=BBBB-CCCC'],
      ['/api/v1/auth/cli/callback?port=53682&state=aaaaaaaaaaaaaaaaaaaa'],
    ])('GET %s is no CLI login page', async (path) => {
      const res = await (await loggedInAgent(base, 'alice')).get(path).set(...REMOTE);
      expect(res.text).not.toMatch(/verification code|command-line access/i);
    });

    test.each([['/api/v1/auth/cli/device'], ['/api/v1/auth/cli/device/token'], ['/api/v1/auth/cli/token']])(
      'POST %s issues nothing', async (path) => {
        const res = await request(base).post(path).set(...REMOTE).send({});
        expect([403, 404]).toContain(res.status);
      },
    );
  });
});
