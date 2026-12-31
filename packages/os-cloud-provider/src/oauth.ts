/**
 * The Manager's OAuth authorization server, as the CLI uses it: discovery
 * (RFC 8414), the device authorization grant (RFC 8628) for `mieweb login`,
 * refresh, and revocation (RFC 7009). The CLI is a public client whose
 * client_id is the URL of its metadata document on os.mieweb.org; every
 * Manager ships that document pre-registered
 * (/etc/opensource-server/oauth-metadata.d/mieweb-cli.json), so it never
 * fetches it.
 *
 * Every endpoint must be on the Manager's own origin: discovery is the only
 * input that decides where tokens are sent.
 *
 * Never put response bodies (which may contain tokens) into diagnostics.
 */

export const CLI_CLIENT_ID = 'https://os.mieweb.org/oauth/mieweb-cli.json';
export const SCOPE = 'full_access';
export const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

export interface ServerMetadata {
  issuer: string;
  tokenEndpoint: string;
  deviceAuthorizationEndpoint?: string;
  revocationEndpoint?: string;
}

/** A token endpoint (or similar) answer: the parsed JSON body, or {} when it wasn't JSON. */
export interface OAuthResult {
  response: Response;
  body: Record<string, unknown>;
}

export class OAuthNetworkError extends Error {}

/** `value` as a URL on the Manager's origin, or undefined. */
function sameOrigin(value: unknown, instanceUrl: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.origin !== new URL(instanceUrl).origin || url.username || url.password || url.hash) return undefined;
  return url.href;
}

async function send(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs = 15_000,
): Promise<OAuthResult> {
  signal.throwIfAborted();
  // The caller's abort stops the request until a response arrives; after
  // that only the timeout can, so a response that arrived (it may carry
  // issued tokens) is still read and returned, and the caller can revoke it.
  const cancel = new AbortController();
  const onAbort = (): void => cancel.abort(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  let response: Response;
  let text: string;
  try {
    response = await fetchFn(url, { ...init, signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(timeoutMs)]), redirect: 'manual' });
    signal.removeEventListener('abort', onAbort);
    text = await response.text();
  } catch (err) {
    signal.throwIfAborted();
    throw new OAuthNetworkError('Cannot reach the Manager for sign-in.', { cause: err });
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    /* not JSON: callers treat it as a failed request */
  }
  return { response, body };
}

/** POST an application/x-www-form-urlencoded OAuth request. */
export function postForm(
  fetchFn: typeof fetch,
  url: string,
  params: Record<string, string>,
  signal: AbortSignal,
  timeoutMs?: number,
): Promise<OAuthResult> {
  return send(fetchFn, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  }, signal, timeoutMs);
}

/**
 * The Manager's authorization server metadata. Returns null when the Manager
 * has none (it predates OAuth); throws when it's unusable.
 */
export async function discover(fetchFn: typeof fetch, instanceUrl: string, signal: AbortSignal): Promise<ServerMetadata | null> {
  const { response, body } = await send(fetchFn, `${instanceUrl}/.well-known/oauth-authorization-server`, {
    headers: { Accept: 'application/json' },
  }, signal);
  if ([404, 405, 501].includes(response.status)) return null;
  if (!response.ok || typeof body.issuer !== 'string') throw new Error('The Manager returned invalid sign-in metadata.');
  const tokenEndpoint = sameOrigin(body.token_endpoint, instanceUrl);
  if (!tokenEndpoint) throw new Error('The Manager returned an unsafe sign-in endpoint.');
  const optional = (field: string): string | undefined => {
    if (body[field] === undefined) return undefined;
    const url = sameOrigin(body[field], instanceUrl);
    if (!url) throw new Error('The Manager returned an unsafe sign-in endpoint.');
    return url;
  };
  return {
    issuer: body.issuer,
    tokenEndpoint,
    deviceAuthorizationEndpoint: optional('device_authorization_endpoint'),
    revocationEndpoint: optional('revocation_endpoint'),
  };
}

/**
 * The page to type the code on. Like `gh`, the CLI never opens
 * verification_uri_complete (the Manager ignores a code in the link anyway).
 * It must be on the Manager's origin.
 */
export function verificationUrl(body: Record<string, unknown>, instanceUrl: string): string {
  const href = sameOrigin(body.verification_uri, instanceUrl);
  if (!href || new URL(href).search !== '') throw new Error('The Manager returned an unsafe sign-in URL.');
  return href;
}

/** OAuth error code of a failed request, if it has one. */
export function oauthError(result: OAuthResult): string | undefined {
  return typeof result.body.error === 'string' ? result.body.error : undefined;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}

/** A successful token response, or throws. */
export function tokenSet(result: OAuthResult, now: number): TokenSet {
  const { access_token: access, refresh_token: refresh, expires_in: expiresIn, token_type: type } = result.body;
  if (typeof access !== 'string' || !access || typeof refresh !== 'string' || !refresh ||
      typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0 ||
      typeof type !== 'string' || type.toLowerCase() !== 'bearer') {
    throw new Error('The Manager returned an invalid sign-in credential.');
  }
  return { accessToken: access, refreshToken: refresh, expiresAt: new Date(now + expiresIn * 1000).toISOString() };
}

/** Revoke a refresh token, which ends its whole login (grant). Throws on failure. */
export async function revokeRefreshToken(
  fetchFn: typeof fetch,
  revocationEndpoint: string,
  refreshToken: string,
  signal: AbortSignal,
): Promise<void> {
  const result = await postForm(fetchFn, revocationEndpoint, {
    client_id: CLI_CLIENT_ID, token: refreshToken, token_type_hint: 'refresh_token',
  }, signal);
  if (!result.response.ok) throw new Error(`Revocation failed (${result.response.status})`);
}
