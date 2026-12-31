/**
 * Read-modify-write of a small machine-local file (the login cache,
 * known_hosts). Written atomically (`write-file-atomic`) with mode 0600, in a
 * 0700 directory, so readers never see a partial file.
 *
 * `withFileLock` serializes such updates across processes (two `mieweb`
 * commands refreshing one login at once would otherwise both spend the same
 * single-use refresh token).
 */

import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname } from 'node:path';
import writeFileAtomic from 'write-file-atomic';

/** Apply `update` to the file's contents (null when missing); return null to leave it as is. */
export async function updateFile(path: string, update: (current: string | null) => string | null): Promise<void> {
  let current: string | null = null;
  try {
    current = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const next = update(current);
  if (next === null || next === current) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, next, { mode: 0o600 });
}

export interface LockOptions {
  /** A lock older than this is from a crashed process and is taken over (default 30 s). */
  staleMs?: number;
  /** Give up waiting after this long (default 20 s). */
  timeoutMs?: number;
}

/**
 * Run `fn` holding `<path>.lock`, an exclusively created file. Holders must
 * finish well within `staleMs`; network calls made under the lock need their
 * own shorter timeouts.
 */
export async function withFileLock<T>(path: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const lock = `${path}.lock`;
  const staleMs = opts.staleMs ?? 30_000;
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      const handle = await open(lock, 'wx', 0o600);
      await handle.writeFile(String(process.pid)).finally(() => handle.close());
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    try {
      if (Date.now() - (await stat(lock)).mtimeMs > staleMs) {
        await rm(lock, { force: true });
        continue;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${lock}; delete it if no other mieweb command is running`);
    await delay(50 + Math.floor(Math.random() * 50));
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true });
  }
}
