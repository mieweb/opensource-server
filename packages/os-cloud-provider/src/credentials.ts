/**
 * Machine-local login cache: `~/.mieweb/os.json`, keyed by instance URL so a
 * user can be logged into os.mieweb.org and a self-hosted instance at once
 * (mirrors wrangler's `~/.wrangler` cache). Written 0600 in a 0700 directory.
 *
 * `MIEWEB_OS_CREDENTIALS` (from the provider env) overrides the file path.
 *
 * A login is an OAuth access token + refresh token from the Manager's device
 * flow (auth.ts). Entries in another shape (API keys saved by CLI versions
 * before OAuth sign-in) are treated as no login.
 *
 * Every update holds the file's lock, so concurrent commands can't lose each
 * other's writes or spend one refresh token twice (tokens.ts).
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderEnv } from '@mieweb/deploy-contract';
import { updateFile, withFileLock } from './json-file.ts';

export interface StoredCredential {
  accessToken: string;
  refreshToken: string;
  /** ISO time the access token expires. */
  expiresAt: string;
  /** Endpoints from the Manager's metadata at login (same origin as the instance). */
  tokenEndpoint: string;
  revocationEndpoint?: string;
  user?: string;
  savedAt: string;
}

/** An entry this CLI can use; anything else (an older CLI's API key) is no login. */
function usable(entry: unknown): StoredCredential | null {
  const c = entry as Partial<StoredCredential> | undefined;
  return c && typeof c.accessToken === 'string' && typeof c.refreshToken === 'string' &&
    typeof c.expiresAt === 'string' && typeof c.tokenEndpoint === 'string' ? c as StoredCredential : null;
}

interface CredentialFile {
  version: 1;
  instances: Record<string, unknown>;
}

export function credentialsPath(env: ProviderEnv): string {
  const override = env.MIEWEB_OS_CREDENTIALS?.trim();
  return override ? override : join(env.HOME?.trim() || homedir(), '.mieweb', 'os.json');
}

function parse(path: string, text: string | null): CredentialFile {
  if (text === null) return { version: 1, instances: {} };
  try {
    return { version: 1, instances: { ...((JSON.parse(text) as Partial<CredentialFile>).instances ?? {}) } };
  } catch {
    throw new Error(`Credential cache ${path} is not valid JSON; delete it and run \`mieweb login\` again`);
  }
}

export async function readCredential(env: ProviderEnv, instanceUrl: string): Promise<StoredCredential | null> {
  const path = credentialsPath(env);
  try {
    return usable(parse(path, await readFile(path, 'utf8')).instances[instanceUrl]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Run `fn` holding the credential cache's lock (use the `*Locked` writers inside). */
export function withCredentialLock<T>(env: ProviderEnv, fn: () => Promise<T>): Promise<T> {
  return withFileLock(credentialsPath(env), fn);
}

/** writeCredential for a caller that already holds the lock. */
export async function writeCredentialLocked(
  env: ProviderEnv,
  instanceUrl: string,
  cred: StoredCredential | null,
): Promise<StoredCredential | null> {
  const path = credentialsPath(env);
  let previous: StoredCredential | null = null;
  await updateFile(path, (text) => {
    const data = parse(path, text);
    const existing = data.instances[instanceUrl];
    previous = usable(existing);
    if (cred) data.instances[instanceUrl] = cred;
    else if (existing !== undefined) delete data.instances[instanceUrl];
    else return null;
    return `${JSON.stringify(data, null, 2)}\n`;
  });
  return previous;
}

/**
 * Set (or with `cred` null, remove) the instance's login. Returns the
 * credential it replaced, so it can be revoked.
 */
export function writeCredential(
  env: ProviderEnv,
  instanceUrl: string,
  cred: StoredCredential | null,
): Promise<StoredCredential | null> {
  return withCredentialLock(env, () => writeCredentialLocked(env, instanceUrl, cred));
}
