/**
 * oidc-provider configuration: the manager's OAuth 2.1 authorization server.
 *
 * One Provider per public origin (issuer), created on first use and cached.
 * The issuer has to be fixed when a Provider is constructed, but the manager
 * derives its public origin from each request (trust proxy), so this keeps
 * the issuer request-derived with no extra setting. All Providers share the
 * same database (adapter.js), so clients and grants are visible from every
 * origin, while each token is audienced to the origin it was issued for.
 */

const crypto = require('crypto');
const { LRUCache } = require('lru-cache');
const { Provider, errors } = require('oidc-provider');
const { SequelizeAdapter } = require('./adapter');
const { setPage } = require('./views');
const { User } = require('../../models');
const devicePages = require('./device-pages');
const CLI_CLIENT = require('./mieweb-cli.json');
const {
  SUPPORTED_SCOPES,
  SCOPE,
  ACCESS_TOKEN_TTL_SEC,
  REFRESH_TOKEN_TTL_SEC,
  CODE_TTL_SEC,
  DEVICE_CODE_TTL_SEC,
  isManagerResource,
  metadataDocumentAllowed,
} = require('./service/policy');

const DAY = 24 * 60 * 60;

// Signing keys: tokens are opaque and no ID tokens are issued, so these sign
// nothing persistent. Generated per process to avoid the library's shared
// development keys.
let jwks;
function getJwks() {
  if (!jwks) {
    // RS256: the provider's default for client metadata such as
    // id_token_signed_response_alg.
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    jwks = { keys: [{ ...privateKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig', kid: crypto.randomUUID() }] };
  }
  return jwks;
}

async function renderError(ctx, out) {
  await setPage(ctx, 'error', {
    title: 'Authorization failed',
    message: out.error_description || 'The request could not be completed.',
    code: out.error || 'invalid_request',
  });
}

/**
 * Not an OpenID provider yet: no ID tokens (and no persistent signing keys,
 * userinfo or scope enforcement for them). The library can't drop `openid`,
 * so it's removed from the discovery document, requests naming it are
 * refused (policy.unsupportedScopeProblem), and
 * /.well-known/openid-configuration is a 404 (router.js). Supporting OpenID
 * Connect is a follow-up: remove this then.
 */
async function hideOpenId(ctx, next) {
  await next();
  if (ctx.oidc?.route === 'discovery' && Array.isArray(ctx.body?.scopes_supported)) {
    ctx.body.scopes_supported = ctx.body.scopes_supported.filter((s) => s !== 'openid');
  }
}

/** Provider configuration for one origin. */
function baseConfiguration(origin, { cookieKeys }) {
  return {
    adapter: (model) => new SequelizeAdapter(model),
    // `mieweb login`'s metadata document (published at its client_id URL on
    // os.mieweb.org), shipped as a static client under that URL so the
    // manager never fetches it: air-gapped installs work, and its device-only
    // metadata is accepted, which a fetched document can't be yet (CIMD
    // draft-03 §6; oauth-wg/draft-ietf-oauth-client-id-metadata-document#131).
    clients: [{ ...CLI_CLIENT }],
    jwks: getJwks(),
    cookies: { keys: cookieKeys },
    scopes: SUPPORTED_SCOPES,
    // oidc-provider always has the `openid` scope (it requires this claim);
    // hideOpenId keeps it out of discovery; requests naming it are refused
    // (policy.unsupportedScopeProblem).
    claims: { openid: ['sub'] },
    responseTypes: ['code'],
    pkce: { required: () => true },
    // Metadata-document clients are public (PKCE, no secret). private_key_jwt
    // (asymmetric keys in the document's jwks_uri) is a possible follow-up.
    // `none` for metadata-document clients; a secret for owned clients
    // (service/client-auth.js accepts either secret method).
    clientAuthMethods: ['none', 'client_secret_basic', 'client_secret_post'],
    clientDefaults: {
      // MCP clients are mostly native apps (loopback or custom-scheme
      // redirects) and their metadata documents rarely set
      // application_type; the OIDC default ('web') would reject vscode://
      // and similar. allowClient below still enforces our policy.
      application_type: 'native',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      scope: SCOPE,
      token_endpoint_auth_method: 'none',
    },
    routes: {
      authorization: '/authorize',
      token: '/token',
      revocation: '/revoke',
      device_authorization: '/device/auth',
      code_verification: '/device',
      jwks: '/jwks',
      end_session: '/session/end',
    },
    features: {
      devInteractions: { enabled: false },
      userinfo: { enabled: false },
      revocation: { enabled: true },
      // Machine-to-machine access (issue #518), for owned clients created on
      // the API keys page only: metadataDocumentAllowed refuses the grant to
      // metadata-document clients, which can't hold a secret.
      clientCredentials: { enabled: true },
      // `mieweb login` and other command-line clients (RFC 8628); the pages
      // are device-pages.js.
      deviceFlow: {
        enabled: true,
        charset: 'base-20',
        mask: '****-****',
        userCodeInputSource: devicePages.userCodeInputSource,
        userCodeConfirmSource: devicePages.userCodeConfirmSource,
        successSource: devicePages.successSource,
      },
      // The only way third-party clients identify themselves: no dynamic
      // client registration, on purpose (see
      // mie-opensource-landing/docs/developers/oauth.md). The provider's
      // fetch refuses special-use addresses at connect time (SSRF);
      // allowClient applies our policy to the document.
      clientIdMetadataDocument: {
        enabled: true,
        ack: 'draft-03',
        allowClient: (ctx, client) => metadataDocumentAllowed(client),
      },
      resourceIndicators: {
        enabled: true,
        // No `resource` sent: the manager origin, or what was granted.
        defaultResource: (ctx, client, oneOf) => (oneOf ? [].concat(oneOf)[0] : origin),
        useGrantedResource: () => true,
        getResourceServerInfo(ctx, resource) {
          if (!isManagerResource(resource, origin)) {
            throw new errors.InvalidTarget(`This authorization server only issues tokens for ${origin}`);
          }
          return { scope: SCOPE, audience: origin, accessTokenFormat: 'opaque', accessTokenTTL: ACCESS_TOKEN_TTL_SEC };
        },
      },
    },
    ttl: {
      AccessToken: ACCESS_TOKEN_TTL_SEC,
      AuthorizationCode: CODE_TTL_SEC,
      ClientCredentials: ACCESS_TOKEN_TTL_SEC,
      DeviceCode: DEVICE_CODE_TTL_SEC,
      Grant: 365 * DAY,
      Interaction: 10 * 60,
      RefreshToken: REFRESH_TOKEN_TTL_SEC,
      Session: DAY,
    },
    rotateRefreshToken: true,
    issueRefreshToken: async (ctx, client) => client.grantTypeAllowed('refresh_token'),
    // Tokens outlive the provider's internal session (it isn't the user's
    // manager session); they end by expiry or by revoking the grant.
    expiresWithSession: async () => false,
    // Consent is shown on every authorization; the grant the consent page
    // just created is the only one loaded.
    async loadExistingGrant(ctx) {
      const grantId = ctx.oidc.result?.consent?.grantId;
      return grantId ? ctx.oidc.provider.Grant.find(grantId) : undefined;
    },
    async findAccount(ctx, sub) {
      const user = await User.findOne({ where: { uid: sub }, attributes: ['uid', 'status'] });
      if (!user || user.status !== 'active') return undefined;
      return { accountId: user.uid, claims: () => ({ sub: user.uid }) };
    },
    interactions: { url: (ctx, interaction) => `/oauth/interaction/${interaction.uid}` },
    // Browser-based MCP clients call the token endpoint cross-origin; none of
    // these endpoints use cookies.
    clientBasedCORS: () => true,
    renderError,
  };
}

/**
 * @param {object} opts
 * @param {string[]} opts.cookieKeys keys signing the provider's own cookies
 * @returns {(origin: string) => Provider}
 */
function createProviderRegistry({ cookieKeys }) {
  // Bounded: Host headers are client-controlled, so a flood of made-up hosts
  // must not grow this without limit. Evicting only costs a rebuild.
  const providers = new LRUCache({ max: 16 });
  return function getProvider(origin) {
    let provider = providers.get(origin);
    if (!provider) {
      provider = new Provider(origin, baseConfiguration(origin, { cookieKeys }));
      provider.proxy = true;
      provider.use(hideOpenId);
      providers.set(origin, provider);
    }
    return provider;
  };
}

module.exports = { createProviderRegistry };
