/**
 * Access tokens for a cached OAuth login, refreshed as needed.
 *
 * Refresh tokens rotate and are single use: the Manager revokes the whole
 * login when one is presented twice. Two `mieweb` commands sharing the cache
 * must therefore never refresh the same token, so refreshing holds the cache
 * lock and re-reads the cache first: whoever got the lock second finds the
 * new token already saved and uses it.
 */

import type { ProviderEnv } from '@mieweb/deploy-contract';
import {
  readCredential, withCredentialLock, writeCredentialLocked, type StoredCredential,
} from './credentials.ts';
import { CLI_CLIENT_ID, oauthError, postForm, tokenSet } from './oauth.ts';

/** Refresh this long before the access token expires. */
const EARLY_REFRESH_MS = 60_000;
/** A refresh runs under the cache lock, which other processes treat as stale after 30 s. */
const REFRESH_TIMEOUT_MS = 15_000;

/** Supplies the Bearer token for Manager requests (client.ts). */
export interface TokenSource {
  /** The current access token, refreshed first when it's about to expire. Null: signed out. */
  get(): Promise<string | null>;
  /** The Manager rejected `stale`: a newer token, or null when there is none. */
  refresh(stale: string): Promise<string | null>;
}

const fresh = (cred: StoredCredential, now: number): boolean => Date.parse(cred.expiresAt) - EARLY_REFRESH_MS > now;

export function loginTokenSource(
  env: ProviderEnv,
  instanceUrl: string,
  initial: StoredCredential,
  fetchFn: typeof fetch = globalThis.fetch,
  now: () => number = Date.now,
): TokenSource {
  let current = initial;

  async function refresh(stale: string): Promise<string | null> {
    return withCredentialLock(env, async () => {
      const cached = await readCredential(env, instanceUrl);
      if (!cached) return null;
      // Another command refreshed (or logged in) meanwhile.
      if (cached.accessToken !== stale && fresh(cached, now())) {
        current = cached;
        return cached.accessToken;
      }
      const result = await postForm(fetchFn, cached.tokenEndpoint, {
        grant_type: 'refresh_token', client_id: CLI_CLIENT_ID, refresh_token: cached.refreshToken,
      }, AbortSignal.timeout(REFRESH_TIMEOUT_MS), REFRESH_TIMEOUT_MS);
      if (!result.response.ok) {
        // Revoked (Authorized apps, logout elsewhere) or expired: the login is gone.
        if (oauthError(result) === 'invalid_grant') await writeCredentialLocked(env, instanceUrl, null);
        return null;
      }
      const next: StoredCredential = { ...cached, ...tokenSet(result, now()), savedAt: new Date(now()).toISOString() };
      await writeCredentialLocked(env, instanceUrl, next);
      current = next;
      return next.accessToken;
    });
  }

  return {
    async get() {
      return fresh(current, now()) ? current.accessToken : refresh(current.accessToken);
    },
    refresh,
  };
}
