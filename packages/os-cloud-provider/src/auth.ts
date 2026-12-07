/**
 * Browser-approved device login: the CLI makes outbound HTTPS requests only.
 * The browser sees a short confirmation code; the private device code remains
 * in this process and is redeemed once approval is complete.
 */

import { setTimeout as delay } from 'node:timers/promises';
import { hostname as osHostname } from 'node:os';
import type { AuthStatus, DeployContext, DeployLogger } from '@mieweb/deploy-contract';
import open from 'open';
import { ManagerClient, type ManagerApi } from './client.ts';
import {
  DEFAULT_INSTANCE_URL,
  instanceFromArgv,
  normalizeInstanceUrl,
  resolveInstanceUrl,
  resolveToken,
} from './config.ts';
import { writeCredential, type StoredCredential } from './credentials.ts';
import type { ProviderDeps } from './deploy.ts';
import { ttyPrompter } from './prompt.ts';

function clientFor(ctx: DeployContext, deps: ProviderDeps, instanceUrl: string, token: string | null): ManagerClient {
  return new ManagerClient({ instanceUrl, token, target: ctx.target, signal: ctx.signal, fetch: deps.fetch });
}

/** The account a token belongs to (`get_session`). */
async function sessionUser(client: ManagerClient): Promise<string> {
  return (await client.call((api) => api.GET('/session')))?.user ?? '';
}

export async function whoami(ctx: DeployContext, deps: ProviderDeps): Promise<AuthStatus> {
  const instanceUrl = resolveInstanceUrl(deps.env, ctx.targetConfig);
  const tok = await resolveToken(deps.env, instanceUrl);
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
  /** Open a URL in the user's browser (default: the `open` package). */
  openBrowser?: (url: string) => void;
  /** Give up waiting after this long, including network requests (default 5 min). */
  timeoutMs?: number;
  /** Separate budget for replacing a previous key after login succeeds (default 5 sec). */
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

type ApiResult = { data?: unknown; error?: unknown; response: Response };

class LoginNetworkError extends Error {}

/** Never put response bodies (which may contain credentials) into diagnostics. */
async function deviceRequest(
  instanceUrl: string,
  deps: ProviderDeps,
  signal: AbortSignal,
  request: (api: ManagerApi) => Promise<ApiResult>,
): Promise<ApiResult> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const client = new ManagerClient({ instanceUrl, token: null, target: 'mieweb', signal: bounded, fetch: deps.fetch });
  try {
    const result = await request(client.api);
    signal.throwIfAborted();
    return result;
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof SyntaxError) throw new Error('The Manager returned an invalid sign-in response.');
    throw new LoginNetworkError('Cannot reach the Manager for sign-in.');
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function payload(result: ApiResult): Record<string, unknown> | undefined {
  return object(object(result.data)?.data);
}

function errorCode(result: ApiResult): string | undefined {
  const code = object(object(result.error)?.error)?.code;
  return typeof code === 'string' ? code : undefined;
}

function retryAfter(response: Response, now: number): number | undefined {
  const value = response.headers.get('retry-after');
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** Both browser URLs must identify exactly this Manager's device approval page. */
function verificationUrl(data: Record<string, unknown>, instanceUrl: string, userCode: string): string {
  const expected = new URL(`${instanceUrl}/api/v1/auth/cli/device`);
  const validate = (value: unknown, complete: boolean): URL => {
    if (typeof value !== 'string') throw new Error('The Manager returned an invalid sign-in URL.');
    let url: URL;
    try { url = new URL(value); } catch { throw new Error('The Manager returned an invalid sign-in URL.'); }
    if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.username || url.password || url.hash ||
        (complete ? url.searchParams.size !== 1 || url.searchParams.get('user_code') !== userCode : url.search !== '')) {
      throw new Error('The Manager returned an unsafe sign-in URL.');
    }
    return url;
  };
  validate(data.verification_uri, false);
  return validate(data.verification_uri_complete, true).href;
}

async function cancelDevice(instanceUrl: string, deps: ProviderDeps, deviceCode: string): Promise<void> {
  // The original signal may already be aborted. Cleanup gets its own short
  // budget and must never replace the reason login failed.
  await deviceRequest(instanceUrl, deps, AbortSignal.timeout(1_000),
    (api) => api.POST('/auth/cli/device/cancel', { body: { device_code: deviceCode } })).catch(() => {});
}

function clientLabel(): string {
  const host = osHostname().toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 40) || 'host';
  return `mieweb-cli@${host}`;
}

export async function login(ctx: DeployContext, deps: ProviderDeps, hooks: LoginHooks = {}): Promise<void> {
  const { logger } = ctx;
  const instanceUrl = await loginInstanceUrl(ctx, deps);
  if (deps.env.MIEWEB_OS_TOKEN?.trim()) {
    logger.warn('MIEWEB_OS_TOKEN is set in the environment and takes precedence over the login cache.');
  }

  const now = hooks.now ?? Date.now;
  const sleep = hooks.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const timeoutMs = hooks.timeoutMs ?? 5 * 60 * 1000;
  const revokeTimeoutMs = hooks.revokeTimeoutMs ?? 5_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error('Invalid sign-in timeout.');
  if (!Number.isFinite(revokeTimeoutMs) || revokeTimeoutMs <= 0 || revokeTimeoutMs > 2_147_483_647) throw new Error('Invalid key cleanup timeout.');
  const timedOut = new Error('Timed out waiting for browser sign-in; run `mieweb login` again.');
  const deadlineController = new AbortController();
  const signal = AbortSignal.any([ctx.signal, deadlineController.signal]);
  let deadline = now() + timeoutMs;
  let timer = setTimeout(() => deadlineController.abort(timedOut), timeoutMs);
  const check = (): void => {
    if (now() >= deadline) deadlineController.abort(timedOut);
    signal.throwIfAborted();
  };
  let deviceCode: string | undefined;
  let saved = false;
  try {
    check();
    // Fail before opening a browser when the selected address isn't a Manager.
    const health = await deviceRequest(instanceUrl, deps, signal, (api) => api.GET('/health'));
    if (!health.response.ok || payload(health)?.status !== 'ok') throw new Error('This address does not appear to be a Manager.');
    check();
    const started = await deviceRequest(instanceUrl, deps, signal,
      (api) => api.POST('/auth/cli/device', { body: { client: clientLabel() } }));
    if ([404, 405, 501].includes(started.response.status) ||
        (started.response.status === 403 && errorCode(started) === 'csrf_invalid')) {
      throw new Error('This Manager does not support device sign-in. Upgrade the Manager, or set MIEWEB_OS_TOKEN to a Manager API key.');
    }
    if (started.response.status === 429) {
      const wait = retryAfter(started.response, now());
      throw new Error(`Too many sign-in attempts. ${wait ? `Try again in ${Math.ceil(wait / 1000)} seconds.` : 'Try again later.'}`);
    }
    if (!started.response.ok) throw new Error('The Manager could not start device sign-in.');
    const data = payload(started);
    // Save a valid private code early so malformed public fields still get
    // best-effort cancellation. It is never printed or passed to the browser.
    if (typeof data?.device_code === 'string' && /^[A-Za-z0-9_-]{43}$/.test(data.device_code)) deviceCode = data.device_code;
    const userCode = data?.user_code;
    const expires = data?.expires_in;
    const interval = data?.interval ?? 5;
    if (!data || !deviceCode || typeof userCode !== 'string' || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(userCode) ||
        typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= 0 || expires > 3600 ||
        typeof interval !== 'number' || !Number.isSafeInteger(interval) || interval <= 0 || interval > 3600) {
      throw new Error('The Manager returned an invalid device sign-in response.');
    }
    const authUrl = verificationUrl(data, instanceUrl, userCode);
    deadline = Math.min(deadline, now() + expires * 1000);
    clearTimeout(timer);
    timer = setTimeout(() => deadlineController.abort(timedOut), Math.max(0, deadline - now()));
    check();
    logger.info(`Sign in at ${instanceUrl} on this computer or another device: ${authUrl}`);
    logger.info(`Confirmation code: ${userCode}`);
    logger.info('Check the Manager address and compare this code with the browser before authorizing. Reject a different code or a sign-in you did not start.');
    (hooks.openBrowser ?? defaultOpenBrowser)(authUrl);

    let intervalMs = Math.max(5, interval) * 1000;
    let waitMs = intervalMs;
    let credential: StoredCredential;
    for (;;) {
      check();
      await sleep(Math.min(waitMs, Math.max(0, deadline - now())), signal);
      check();
      let result: ApiResult;
      try {
        result = await deviceRequest(instanceUrl, deps, signal,
          (api) => api.POST('/auth/cli/device/token', { body: { device_code: deviceCode! } }));
      } catch (err) {
        if (!(err instanceof LoginNetworkError)) throw err;
        // A timed-out connection must reduce polling frequency. The next
        // request still uses the same private code and overall expiry.
        waitMs = Math.max(intervalMs, Math.min(waitMs * 2, 60_000));
        continue;
      }
      check();
      if (result.response.ok) {
        const token = payload(result);
        if (!token || typeof token.key !== 'string' || !token.key || typeof token.id !== 'string' || !token.id ||
            typeof token.user !== 'string' || !token.user) throw new Error('The Manager returned an invalid sign-in credential.');
        credential = { token: token.key, apiKeyId: token.id, user: token.user, savedAt: new Date().toISOString() };
        break;
      }
      const code = errorCode(result);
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
    // Keep the existing per-Manager cache and replacement-key revocation.
    const previous = await writeCredential(deps.env, instanceUrl, credential);
    saved = true;
    clearTimeout(timer);
    if (previous && previous.apiKeyId !== credential.apiKeyId) {
      // Sign-in is complete. Old-key cleanup has a separate budget and cannot
      // turn a saved, usable login into a reported authentication failure.
      const cleanupSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(revokeTimeoutMs)]);
      await revoke(instanceUrl, previous, { ...ctx, signal: cleanupSignal }, deps, logger, { abortIsWarning: true });
    }
    logger.info(`Logged in to ${instanceUrl} as ${credential.user}`);
  } catch (err) {
    if (signal.aborted) throw signal.reason;
    throw err;
  } finally {
    clearTimeout(timer);
    if (deviceCode && !saved) await cancelDevice(instanceUrl, deps, deviceCode);
  }
}

/** Revoke a key (best effort: warns if the Manager can't be reached). */
async function revoke(
  instanceUrl: string,
  key: StoredCredential,
  ctx: DeployContext,
  deps: ProviderDeps,
  logger: DeployLogger,
  options: { abortIsWarning?: boolean } = {},
): Promise<void> {
  try {
    await clientFor(ctx, deps, instanceUrl, key.token).call((api) =>
      api.DELETE('/apikeys/{id}', { params: { path: { id: key.apiKeyId } } }),
    );
  } catch (err) {
    if (!options.abortIsWarning) ctx.signal.throwIfAborted();
    // Already deleted, or no longer valid: nothing left to revoke.
    if (!ctx.signal.aborted && ((err as Error).name === 'AuthError' || (err as { status?: number }).status === 404)) return;
    logger.warn(`Could not revoke API key ${key.apiKeyId} on ${instanceUrl}; delete it under API Keys in the web UI`);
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
