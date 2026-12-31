/**
 * `mieweb login`: the OAuth device authorization grant (RFC 8628) against the
 * Manager's own authorization server, as the client CLI_CLIENT_ID (oauth.ts).
 * The CLI makes outbound HTTPS requests only. Like `gh`, it shows a short
 * code that the user types on the Manager's page (on this computer or another
 * device); the device code stays in this process. The login is an access
 * token plus a rotating refresh token (tokens.ts), listed under "Authorized
 * apps" in the Manager.
 */

import { setTimeout as delay } from 'node:timers/promises';
import type { AuthStatus, DeployContext, DeployLogger } from '@mieweb/deploy-contract';
import open from 'open';
import { ManagerClient } from './client.ts';
import {
  DEFAULT_INSTANCE_URL,
  instanceFromArgv,
  normalizeInstanceUrl,
  resolveInstanceUrl,
  resolveToken,
} from './config.ts';
import { writeCredential, type StoredCredential } from './credentials.ts';
import type { ProviderDeps } from './deploy.ts';
import {
  CLI_CLIENT_ID, DEVICE_CODE_GRANT, OAuthNetworkError, SCOPE,
  discover, oauthError, postForm, revokeRefreshToken, tokenSet, verificationUrl,
  type OAuthResult, type ServerMetadata, type TokenSet,
} from './oauth.ts';
import { ttyPrompter } from './prompt.ts';
import type { TokenSource } from './tokens.ts';

const UPGRADE = 'This Manager does not support device sign-in. Upgrade the Manager, or set MIEWEB_OS_TOKEN to a Manager API key.';

function clientFor(ctx: DeployContext, deps: ProviderDeps, instanceUrl: string, token: string | TokenSource | null): ManagerClient {
  return new ManagerClient({ instanceUrl, token, target: ctx.target, signal: ctx.signal, fetch: deps.fetch });
}

/** The account a token belongs to (`get_session`). */
async function sessionUser(client: ManagerClient): Promise<string> {
  return (await client.call((api) => api.GET('/session')))?.user ?? '';
}

export async function whoami(ctx: DeployContext, deps: ProviderDeps): Promise<AuthStatus> {
  const instanceUrl = resolveInstanceUrl(deps.env, ctx.targetConfig);
  const tok = await resolveToken(deps.env, instanceUrl, deps.fetch);
  if (!tok) return { authenticated: false };
  try {
    const account = await sessionUser(clientFor(ctx, deps, instanceUrl, tok.token));
    return { authenticated: true, account, method: tok.method };
  } catch (err) {
    if ((err as Error).name === 'AuthError') return { authenticated: false, method: tok.method };
    throw err;
  }
}

// --- login ------------------------------------------------------------------

export interface LoginHooks {
  /** Open the page to type `userCode` on (default: the `open` package; the code is for tests). */
  openBrowser?: (url: string, userCode: string) => void;
  /** Give up waiting after this long, including network requests (default 10 min, capped by the code's lifetime). */
  timeoutMs?: number;
  /** Separate budget for ending the previous login after this one is saved (default 5 sec). */
  revokeTimeoutMs?: number;
  /** Clock and abortable delay injection for tests; production uses real time. */
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function defaultOpenBrowser(url: string): void {
  // The URL is always printed too; a missing opener isn't fatal.
  open(url).then(
    (child) => child.on('error', () => {}),
    () => {},
  );
}

/** Instance for `login`: --instance → env → targetConfig.instanceUrl → prompt (default os.mieweb.org). */
async function loginInstanceUrl(ctx: DeployContext, deps: ProviderDeps): Promise<string> {
  const configured =
    instanceFromArgv(ctx.argv) ||
    deps.env.MIEWEB_OS_URL?.trim() ||
    (typeof ctx.targetConfig.instanceUrl === 'string' ? ctx.targetConfig.instanceUrl.trim() : '');
  if (configured) return normalizeInstanceUrl(configured);
  const answer = ((await (deps.prompt ?? ttyPrompter)(`Manager URL [${DEFAULT_INSTANCE_URL}]: `, false)) ?? '').trim();
  return normalizeInstanceUrl(answer || DEFAULT_INSTANCE_URL);
}

/** GET /api/v1/health: fail before opening a browser when the address isn't a Manager. */
async function checkManager(instanceUrl: string, deps: ProviderDeps, signal: AbortSignal): Promise<void> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const client = new ManagerClient({ instanceUrl, token: null, target: 'mieweb', signal: bounded, fetch: deps.fetch });
  let result: { data?: unknown; response: Response };
  try {
    result = await client.api.GET('/health');
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof SyntaxError) throw new Error('This address does not appear to be a Manager.');
    throw new OAuthNetworkError('Cannot reach the Manager for sign-in.');
  }
  const status = (result.data as { data?: { status?: unknown } } | undefined)?.data?.status;
  if (!result.response.ok || status !== 'ok') throw new Error('This address does not appear to be a Manager.');
}

function retryAfter(response: Response, now: number): number | undefined {
  const value = response.headers.get('retry-after');
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

const DEVICE_CODE = /^[\x21-\x7e]{1,512}$/;
const USER_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const seconds = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= 3600;

export async function login(ctx: DeployContext, deps: ProviderDeps, hooks: LoginHooks = {}): Promise<void> {
  const { logger } = ctx;
  const instanceUrl = await loginInstanceUrl(ctx, deps);
  if (deps.env.MIEWEB_OS_TOKEN?.trim()) {
    logger.warn('MIEWEB_OS_TOKEN is set in the environment and takes precedence over the login cache.');
  }

  const fetchFn = deps.fetch ?? globalThis.fetch;
  const now = hooks.now ?? Date.now;
  const sleep = hooks.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const timeoutMs = hooks.timeoutMs ?? 10 * 60 * 1000;
  const revokeTimeoutMs = hooks.revokeTimeoutMs ?? 5_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error('Invalid sign-in timeout.');
  if (!Number.isFinite(revokeTimeoutMs) || revokeTimeoutMs <= 0 || revokeTimeoutMs > 2_147_483_647) throw new Error('Invalid login cleanup timeout.');
  const timedOut = new Error('Timed out waiting for browser sign-in; run `mieweb login` again.');
  const deadlineController = new AbortController();
  const signal = AbortSignal.any([ctx.signal, deadlineController.signal]);
  let deadline = now() + timeoutMs;
  let timer = setTimeout(() => deadlineController.abort(timedOut), timeoutMs);
  const check = (): void => {
    if (now() >= deadline) deadlineController.abort(timedOut);
    signal.throwIfAborted();
  };
  let meta: ServerMetadata | null = null;
  let tokens: TokenSet | undefined;
  let saved = false;
  try {
    check();
    await checkManager(instanceUrl, deps, signal);
    check();
    meta = await discover(fetchFn, instanceUrl, signal);
    if (!meta?.deviceAuthorizationEndpoint) throw new Error(UPGRADE);
    check();

    const started = await postForm(fetchFn, meta.deviceAuthorizationEndpoint, { client_id: CLI_CLIENT_ID, scope: SCOPE }, signal);
    check();
    if (started.response.status === 429) {
      const wait = retryAfter(started.response, now());
      throw new Error(`Too many sign-in attempts. ${wait ? `Try again in ${Math.ceil(wait / 1000)} seconds.` : 'Try again later.'}`);
    }
    if ([404, 405, 501].includes(started.response.status) || ['unauthorized_client', 'invalid_client'].includes(oauthError(started) ?? '')) {
      throw new Error(UPGRADE);
    }
    if (!started.response.ok) throw new Error('The Manager could not start device sign-in.');
    const { device_code: deviceCode, user_code: userCode, expires_in: expires, interval = 5 } = started.body;
    if (typeof deviceCode !== 'string' || !DEVICE_CODE.test(deviceCode) || typeof userCode !== 'string' ||
        !USER_CODE.test(userCode) || !seconds(expires) || !seconds(interval)) {
      throw new Error('The Manager returned an invalid device sign-in response.');
    }
    const authUrl = verificationUrl(started.body, instanceUrl);
    deadline = Math.min(deadline, now() + expires * 1000);
    clearTimeout(timer);
    timer = setTimeout(() => deadlineController.abort(timedOut), Math.max(0, deadline - now()));
    check();
    logger.info(`Open ${authUrl} on this computer or another device and enter the code: ${userCode}`);
    logger.info('Check that the page is on your Manager before you sign in.');
    (hooks.openBrowser ?? defaultOpenBrowser)(authUrl, userCode);

    let intervalMs = Math.max(5, interval) * 1000;
    let waitMs = intervalMs;
    for (;;) {
      check();
      await sleep(Math.min(waitMs, Math.max(0, deadline - now())), signal);
      check();
      let result: OAuthResult;
      try {
        result = await postForm(fetchFn, meta.tokenEndpoint, {
          grant_type: DEVICE_CODE_GRANT, device_code: deviceCode, client_id: CLI_CLIENT_ID,
        }, signal);
      } catch (err) {
        if (!(err instanceof OAuthNetworkError)) throw err;
        // A timed-out connection must reduce polling frequency. The next
        // request still uses the same device code and overall expiry.
        waitMs = Math.max(intervalMs, Math.min(waitMs * 2, 60_000));
        continue;
      }
      // Keep tokens that arrived even if we're aborted now, so they're revoked.
      if (result.response.ok) {
        tokens = tokenSet(result, Date.now());
        break;
      }
      check();
      const code = oauthError(result);
      if (code === 'authorization_pending') { waitMs = intervalMs; continue; }
      if (code === 'slow_down') { intervalMs += 5000; waitMs = intervalMs; continue; }
      if (result.response.status === 429) {
        intervalMs = Math.max(intervalMs + 5000, retryAfter(result.response, now()) ?? 0);
        waitMs = intervalMs;
        continue;
      }
      if (code === 'access_denied') throw new Error('Browser sign-in was denied; run `mieweb login` to try again.');
      if (code === 'expired_token') throw new Error('The sign-in request expired; run `mieweb login` again.');
      if (code === 'invalid_grant') throw new Error('The sign-in request is invalid or already used; run `mieweb login` again.');
      throw new Error('The Manager could not complete device sign-in.');
    }
    check();

    const bounded = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const user = await sessionUser(new ManagerClient({
      instanceUrl, token: tokens.accessToken, target: ctx.target, signal: bounded, fetch: deps.fetch,
    }));
    check();
    const credential: StoredCredential = {
      ...tokens,
      tokenEndpoint: meta.tokenEndpoint,
      ...(meta.revocationEndpoint ? { revocationEndpoint: meta.revocationEndpoint } : {}),
      user,
      savedAt: new Date().toISOString(),
    };
    const previous = await writeCredential(deps.env, instanceUrl, credential);
    saved = true;
    clearTimeout(timer);
    if (previous) {
      // Sign-in is complete. Ending the old login has a separate budget and
      // cannot turn a saved, usable login into a reported failure.
      const cleanupSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(revokeTimeoutMs)]);
      await revoke(instanceUrl, previous, { ...ctx, signal: cleanupSignal }, deps, logger, { abortIsWarning: true });
    }
    logger.info(`Logged in to ${instanceUrl} as ${credential.user}`);
  } catch (err) {
    if (signal.aborted) throw signal.reason;
    throw err;
  } finally {
    clearTimeout(timer);
    // Tokens we couldn't save would leave a login nobody holds: end it. The
    // original signal may already be aborted, so cleanup gets its own short
    // budget and never replaces the reason login failed.
    if (tokens && !saved && meta?.revocationEndpoint) {
      await revokeRefreshToken(fetchFn, meta.revocationEndpoint, tokens.refreshToken, AbortSignal.timeout(1_000)).catch(() => {});
    }
  }
}

/** End a saved login on the Manager (best effort: warns if it can't). */
async function revoke(
  instanceUrl: string,
  cred: StoredCredential,
  ctx: DeployContext,
  deps: ProviderDeps,
  logger: DeployLogger,
  options: { abortIsWarning?: boolean } = {},
): Promise<void> {
  try {
    if (!cred.revocationEndpoint) throw new Error('no revocation endpoint');
    await revokeRefreshToken(deps.fetch ?? globalThis.fetch, cred.revocationEndpoint, cred.refreshToken, ctx.signal);
  } catch {
    if (!options.abortIsWarning) ctx.signal.throwIfAborted();
    logger.warn(`Could not end the previous login on ${instanceUrl}; revoke "mieweb CLI" under Authorized apps in the web UI`);
  }
}

export async function logout(ctx: DeployContext, deps: ProviderDeps): Promise<void> {
  const { logger } = ctx;
  const explicit = instanceFromArgv(ctx.argv) || deps.env.MIEWEB_OS_URL?.trim();
  const instanceUrl = explicit ? normalizeInstanceUrl(explicit) : resolveInstanceUrl(deps.env, ctx.targetConfig);
  if (deps.env.MIEWEB_OS_TOKEN?.trim()) {
    logger.warn('MIEWEB_OS_TOKEN is set in the environment; logout cannot clear it. Unset it to fully log out.');
  }
  const previous = await writeCredential(deps.env, instanceUrl, null);
  if (previous) await revoke(instanceUrl, previous, ctx, deps, logger);
  logger.info(previous ? `Logged out of ${instanceUrl}` : `Not logged in to ${instanceUrl}`);
}
