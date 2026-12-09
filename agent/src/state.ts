/** Persistent agent state: last applied config ETag + per-service apply
 * results + pending per-volume provisioning results, stored as JSON under the
 * state dir. */

import fs from 'fs';
import path from 'path';
import { log } from './log';
import type { ApplyResult, VolumeResult } from './types';

export class State {
  etag?: string;
  lastApply: Record<string, ApplyResult> = {};
  // True once THIS agent has enabled/started the mail units. Guards the
  // shutdown paths: an agent must never stop a postfix/dovecot it did not
  // start (e.g. a host's own unrelated mail setup).
  mailManaged = false;
  // Keep Postfix SRS maps disabled across retries while PostSRSd is down.
  postsrsdUnavailable = false;
  // Last full apply ran PostSRSd (mail holder with a hostname); checked on
  // every run so a daemon that dies behind a cached ETag is noticed.
  srsActive = false;
  // Volume provisioning results not yet confirmed delivered to the manager.
  // Persisted so they survive a process exit between reconcile and the next
  // check-in — otherwise a saved ETag would 304 the next run and the result
  // would be lost, leaving the volume pending until the create barrier times
  // out. Cleared only after a check-in that carried them completes.
  pendingVolumeResults: Record<string, VolumeResult> = {};

  private constructor(private readonly file: string) {}

  static load(stateDir: string): State {
    const state = new State(path.join(stateDir, 'state.json'));
    let raw: string;
    try {
      raw = fs.readFileSync(state.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return state; // first run
      throw err;
    }
    try {
      const data = JSON.parse(raw) as {
        etag?: string;
        lastApply?: Record<string, ApplyResult>;
        mailManaged?: boolean;
        postsrsdUnavailable?: boolean;
        srsActive?: boolean;
        pendingVolumeResults?: Record<string, VolumeResult>;
      };
      state.etag = data.etag;
      state.lastApply = data.lastApply ?? {};
      state.mailManaged = data.mailManaged ?? false;
      state.postsrsdUnavailable = data.postsrsdUnavailable ?? false;
      state.srsActive = data.srsActive ?? false;
      state.pendingVolumeResults = data.pendingVolumeResults ?? {};
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      // A corrupt state file just means a full re-apply on this run.
      log.warn(`Ignoring unparsable state file ${state.file}: ${err.message}`);
    }
    return state;
  }

  static invalidateEtag(stateDir: string): void {
    const file = path.join(stateDir, 'state.json');
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || err instanceof SyntaxError) return;
      throw err;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const state = data as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(state, 'etag')) return;
    delete state.etag;
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
  }

  save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(
      this.file,
      JSON.stringify(
        {
          etag: this.etag,
          lastApply: this.lastApply,
          mailManaged: this.mailManaged,
          postsrsdUnavailable: this.postsrsdUnavailable,
          srsActive: this.srsActive,
          pendingVolumeResults: this.pendingVolumeResults,
        },
        null,
        2,
      ),
    );
  }
}
