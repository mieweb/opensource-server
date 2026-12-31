/**
 * OAuth policy: the constants and pure validation rules the rest of the
 * service builds on. No I/O.
 */

const { ApiError } = require('../../../middlewares/api');

/**
 * The single scope (GitHub-style name): everything the user can do. Tokens
 * act as the user with the user's full permissions, exactly like an API key;
 * admin status is derived from group membership on every request, never baked
 * into the token. Finer scopes (e.g. read-only) are a follow-up.
 */
const SCOPE = 'full_access';
/**
 * Every scope this server grants. `openid` is not one: there are no ID tokens
 * yet, so it's hidden (provider.js hideOpenId). Adding OpenID Connect, and
 * finer scopes such as containers:read, is a follow-up.
 */
const SUPPORTED_SCOPES = [SCOPE];
/**
 * Accepted and ignored. `offline_access` asks for a refresh token, which is
 * issued by grant type anyway (oidc-provider drops it from authorization
 * requests itself).
 */
const IGNORED_SCOPES = ['offline_access'];
/** What the consent page lists for each scope (views/oauth/consent.ejs). */
const SCOPE_DESCRIPTIONS = {
  full_access: {
    name: 'Full access',
    description: 'Everything you can do on this manager: containers, sites and the API, including anything added later.',
  },
};

const ACCESS_TOKEN_TTL_SEC = 60 * 60; // 1 h
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60; // 30 d, renewed on every rotation
const CODE_TTL_SEC = 60;
/** How long a device authorization (e.g. `mieweb login`) waits for browser approval. */
const DEVICE_CODE_TTL_SEC = 10 * 60;
/** RFC 8628 §3.5 minimum polling interval; faster polls get `slow_down`. */
const DEVICE_POLL_INTERVAL_SEC = 5;
const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

// Schemes that must never be a redirect target, whatever the client says.
const FORBIDDEN_SCHEMES = new Set([
  'javascript:', 'data:', 'file:', 'vbscript:', 'about:', 'blob:', 'filesystem:',
  'ws:', 'wss:', 'ftp:', 'mailto:', 'tel:', 'sms:',
]);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/**
 * RFC 6749 §3.3: a request without `scope` is handled with this documented
 * default (MCP clients may omit it).
 */
function scopeOrDefault(requested) {
  return String(requested ?? '').trim() || SCOPE;
}

/**
 * Fail closed: why a request naming any scope we don't grant (openid, a
 * future containers:read, ...) is refused with
 * invalid_scope, or null when it's acceptable. Unknown scopes are never
 * dropped or widened to full_access: a client asking for less must not get
 * more.
 */
function unsupportedScopeProblem(requested) {
  const unsupported = scopeOrDefault(requested).split(/\s+/)
    .filter((s) => !SUPPORTED_SCOPES.includes(s) && !IGNORED_SCOPES.includes(s));
  if (!unsupported.length) return null;
  return `Unsupported scope ${unsupported.map((s) => JSON.stringify(s)).join(', ')}; this server grants ${SUPPORTED_SCOPES.join(' ')}`;
}

/** Thrown for OAuth protocol errors; rendered as `{ error, error_description }`. */
function oauthError(code, description, status = 400) {
  return new ApiError(status, code, description);
}

function isLoopbackHttp(u) {
  return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
}

/**
 * Redirect URI policy for Client ID Metadata Documents (applied to every
 * URI in a fetched document, provider.js allowClient):
 *   - https to any host;
 *   - http only to a loopback host (any port, RFC 8252 §7.3);
 *   - private-use custom schemes for native apps (vscode://, cursor://, ...).
 * No fragments, no dangerous schemes. A scheme allowlist would add nothing:
 * https to any host is allowed anyway, and the consent screen shows the
 * redirect target to the user.
 *
 * @returns {string|null} why the URI is rejected, or null when acceptable
 */
function redirectUriProblem(uri) {
  if (typeof uri !== 'string' || uri.length === 0 || uri.length > 2048) return 'must be a non-empty string';
  let u;
  try {
    u = new URL(uri);
  } catch {
    return 'is not an absolute URI';
  }
  if (u.hash || uri.includes('#')) return 'must not contain a fragment';
  if (u.username || u.password) return 'must not contain credentials';
  if (FORBIDDEN_SCHEMES.has(u.protocol)) return `scheme ${u.protocol} is not allowed`;
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:') return isLoopbackHttp(u) ? null : 'http is only allowed for loopback hosts';
  if (!/^[a-z][a-z0-9+.-]*:$/.test(u.protocol)) return 'has an invalid scheme';
  return null;
}

/**
 * Grants a Client ID Metadata Document client may use: the authorization code
 * flow, the device flow (command-line clients such as `mieweb login`), or
 * both. Not client_credentials: that's for owned clients, and a document
 * can't hold a secret.
 */
const METADATA_DOCUMENT_GRANT_TYPES = new Set(['authorization_code', 'refresh_token', DEVICE_CODE_GRANT]);

/**
 * Our policy for a client's metadata document, fetched (allowClient) or
 * pre-registered (../preregistered-clients.js): redirect URIs and grant types.
 *
 * @returns {string|null} why the document is refused, or null when acceptable
 */
function metadataProblem({ redirect_uris: uris = [], grant_types: grants = ['authorization_code'] }) {
  if (!Array.isArray(uris) || !Array.isArray(grants)) return 'redirect_uris and grant_types must be arrays';
  for (const uri of uris) {
    const problem = redirectUriProblem(uri);
    if (problem) return `redirect_uri ${JSON.stringify(String(uri).slice(0, 200))} ${problem}`;
  }
  const grant = grants.find((g) => !METADATA_DOCUMENT_GRANT_TYPES.has(g));
  return grant === undefined ? null : `grant_type ${JSON.stringify(String(grant))} is not allowed`;
}

/** The provider's allowClient for a fetched metadata document. */
function metadataDocumentAllowed(client) {
  return !metadataProblem({ redirect_uris: client.redirectUris, grant_types: client.grantTypes });
}

/**
 * RFC 8707 `resource`: it must identify this manager (its origin, or any
 * path on it such as /mcp). Tokens are audienced to the origin either way;
 * mie-opensource-landing/docs/developers/oauth.md explains why /mcp and
 * /api/v1 share one audience.
 */
function isManagerResource(resource, origin) {
  let u;
  try {
    u = new URL(String(resource));
  } catch {
    return false;
  }
  return !u.hash && u.origin.toLowerCase() === origin;
}

/** A redirect to a program on the user's own computer (any program can listen there). */
function isLoopbackRedirect(uri) {
  try {
    return isLoopbackHttp(new URL(uri));
  } catch {
    return false;
  }
}

module.exports = {
  SCOPE,
  SUPPORTED_SCOPES,
  scopeOrDefault,
  unsupportedScopeProblem,
  ACCESS_TOKEN_TTL_SEC,
  REFRESH_TOKEN_TTL_SEC,
  CODE_TTL_SEC,
  SCOPE_DESCRIPTIONS,
  DEVICE_CODE_TTL_SEC,
  DEVICE_POLL_INTERVAL_SEC,
  DEVICE_CODE_GRANT,
  oauthError,
  redirectUriProblem,
  isManagerResource,
  metadataProblem,
  metadataDocumentAllowed,
  isLoopbackRedirect,
};
