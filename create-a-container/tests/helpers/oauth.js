/**
 * OAuth flow helpers: a Client ID Metadata Document client, the authorization
 * code + PKCE flow with a supertest agent against a listening app (see
 * listen.js), and exchanging the code for tokens.
 *
 * The provider answers /oauth/authorize with a chain of same-origin
 * redirects (interaction, resume) before the final redirect to the client;
 * follow() walks that chain with the agent's cookies.
 */

const crypto = require('crypto');
const request = require('supertest');
const { REMOTE, csrfFrom } = require('./session');

// Node's main realm, where oidc-provider runs and fetches metadata documents
// (see tests/oidc-provider-native.js); a Jest require would give this realm's copy.
const { mainGlobal } = process.getBuiltinModule('module').createRequire(__filename)('../main-realm.js');

const REDIRECT_URI = 'http://127.0.0.1:33418/callback';

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/**
 * Metadata documents served to the provider, by URL. One stub on the
 * main-realm fetch for the whole process (every test file shares it).
 */
function servedDocuments() {
  if (!mainGlobal.__testClientMetadata) {
    const documents = new Map();
    const realFetch = mainGlobal.fetch;
    mainGlobal.fetch = async (url, options) => {
      const doc = documents.get(String(url));
      if (!doc) return realFetch(url, options);
      return new mainGlobal.Response(JSON.stringify(doc), {
        headers: { 'content-type': 'application/json', 'cache-control': 'max-age=0' },
      });
    };
    mainGlobal.__testClientMetadata = documents;
  }
  return mainGlobal.__testClientMetadata;
}

/**
 * A Client ID Metadata Document client (there is no dynamic registration):
 * its document is served at a fresh https URL, which is the client_id.
 * `overrides` change the document; returns it.
 */
async function metadataClient(overrides = {}) {
  const clientId = `https://app.example.com/test-clients/${crypto.randomBytes(6).toString('hex')}.json`;
  const doc = {
    client_id: clientId,
    client_name: 'Test MCP Client',
    redirect_uris: [REDIRECT_URI],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...overrides,
  };
  servedDocuments().set(doc.client_id, doc);
  return doc;
}

function authorizeUrl(client, { challenge, state = 'st-123', redirectUri = REDIRECT_URI, extra = {} }) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'full_access',
  });
  // `extra` overrides; an undefined value leaves the parameter out.
  for (const [k, v] of Object.entries({ state, ...extra })) {
    if (v === undefined) params.delete(k);
    else params.set(k, v);
  }
  return `/oauth/authorize?${params.toString()}`;
}

/**
 * Follow same-origin redirects starting from `res`. Stops at a non-redirect
 * (returns the response) or at a redirect off `base` (returns its URL), e.g.
 * the client's redirect_uri or the SPA login.
 */
async function follow(agent, base, res, { stopAt = [] } = {}) {
  for (let i = 0; i < 10 && res.status >= 300 && res.status < 400; i += 1) {
    const loc = new URL(res.headers.location, base);
    if (loc.origin !== base || stopAt.some((p) => loc.pathname.startsWith(p))) return loc;
    res = await agent.get(`${loc.pathname}${loc.search}`).set(...REMOTE);
  }
  return res;
}

/** GET the authorize URL and follow it to the consent page (or the login bounce). */
async function startAuthorization(agent, base, client, opts = {}) {
  const res = await agent.get(authorizeUrl(client, opts)).set(...REMOTE);
  return follow(agent, base, res, { stopAt: ['/login', '/api/v1/auth/oidc/login'] });
}

/** Submit the consent form on `page`; returns the final redirect URL (to the client). */
async function decide(agent, base, page, decision = 'approve') {
  const action = page.text.match(/<form method="post" action="([^"]+)"/)[1];
  const res = await agent
    .post(action)
    .set(...REMOTE)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), decision });
  return follow(agent, base, res);
}

/**
 * Consent + approve with a logged-in agent.
 * @returns {Promise<{ code, location: URL, verifier }>}
 */
async function authorize(agent, base, client, opts = {}) {
  const { verifier, challenge } = opts.pkce || pkcePair();
  const page = await startAuthorization(agent, base, client, { challenge, ...opts });
  if (page instanceof URL || page.status !== 200) {
    throw new Error(`authorize: ${page instanceof URL ? page.href : `${page.status} ${page.text}`}`);
  }
  const location = await decide(agent, base, page);
  if (!(location instanceof URL)) throw new Error(`consent: ${location.status} ${location.text}`);
  return { code: location.searchParams.get('code'), location, verifier };
}

/** Exchange a code; returns the supertest response. */
function exchangeCode(base, client, { code, verifier, redirectUri = REDIRECT_URI, extra = {} }) {
  return request(base)
    .post('/oauth/token')
    .set(...REMOTE)
    .type('form')
    .send({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      ...extra,
    });
}

function refreshTokens(base, client, refreshToken) {
  return request(base)
    .post('/oauth/token')
    .set(...REMOTE)
    .type('form')
    .send({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: refreshToken });
}

/** authorize + token. Returns the token response body. */
async function obtainTokens(base, agent, client) {
  const { code, verifier } = await authorize(agent, base, client);
  const res = await exchangeCode(base, client, { code, verifier });
  if (res.status !== 200) throw new Error(`token: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

// --- device flow (mieweb login, RFC 8628) -------------------------------------------------

const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/** `mieweb login`: pre-registered under its metadata document's URL (contrib/oauth-metadata.d). */
const CLI_CLIENT_ID = require('../../contrib/oauth-metadata.d/mieweb-cli.json').client_id;

/**
 * A third-party command-line client using the device flow. Its metadata
 * document can't be device-only yet: it needs a response type, so a redirect
 * URI (CIMD draft-03 §6; oauth-wg/draft-ietf-oauth-client-id-metadata-document#131).
 */
function deviceClient(overrides = {}) {
  return metadataClient({
    client_name: 'Other CLI', grant_types: [DEVICE_CODE_GRANT, 'authorization_code', 'refresh_token'], ...overrides,
  });
}

/** POST /oauth/device/auth as the CLI; returns the supertest response. */
function startDevice(base, body = {}) {
  return request(base)
    .post('/oauth/device/auth')
    .set(...REMOTE)
    .type('form')
    .send({ client_id: CLI_CLIENT_ID, scope: 'full_access', ...body });
}

/** One token poll for a device code; returns the supertest response. */
function pollDevice(base, deviceCode, body = {}) {
  return request(base)
    .post('/oauth/token')
    .set(...REMOTE)
    .type('form')
    .send({ grant_type: DEVICE_CODE_GRANT, client_id: CLI_CLIENT_ID, device_code: deviceCode, ...body });
}

/** The action and hidden inputs of the form `id` (or the first form) in `html`. */
function formFields(html, id) {
  const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)];
  const form = id ? forms.find((m) => m[1].includes(`id="${id}"`)) : forms[0];
  if (!form) throw new Error(`no form ${id || ''} in: ${html.slice(0, 500)}`);
  const action = form[1].match(/action="([^"]+)"/)[1].replace(/&amp;/g, '&');
  const fields = {};
  for (const m of form[2].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"\s*\/?>/g)) fields[m[1]] = m[2];
  return { action, fields };
}

const pathOf = (url, base) => {
  const u = new URL(url, base);
  return `${u.pathname}${u.search}`;
};

/**
 * Type `userCode` on the verification page like a browser would, following
 * same-origin redirects (sign-in check, consent), stopping at the SPA login
 * bounce. Returns the final response, or the login URL.
 */
async function enterCode(agent, base, verificationUri, userCode) {
  const page = await agent.get(pathOf(verificationUri, base)).set(...REMOTE);
  if (page.status !== 200) throw new Error(`verification page: ${page.status} ${page.text}`);
  const { action, fields } = formFields(page.text, 'op.deviceInputForm');
  const res = await agent.post(pathOf(action, base)).set(...REMOTE).type('form').send({ ...fields, user_code: userCode });
  return follow(agent, base, res, { stopAt: ['/login', '/api/v1/auth/oidc/login'] });
}

module.exports = {
  REDIRECT_URI,
  CLI_CLIENT_ID,
  DEVICE_CODE_GRANT,
  pkcePair,
  metadataClient,
  authorizeUrl,
  follow,
  startAuthorization,
  decide,
  authorize,
  exchangeCode,
  refreshTokens,
  obtainTokens,
  startDevice,
  pollDevice,
  formFields,
  enterCode,
  deviceClient,
};
