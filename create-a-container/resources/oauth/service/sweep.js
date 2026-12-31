/**
 * Housekeeping: drop expired records (tokens, codes, interactions) and grants
 * nothing can use anymore. Runs opportunistically from /oauth/token, at most
 * hourly.
 *
 * TODO: move this to a scheduled job once the manager has a scheduler; the
 * /oauth/token trigger only runs while someone is using OAuth.
 */

const repo = require('../repository');

const INTERVAL_MS = 60 * 60 * 1000;
let lastRun = 0;

async function sweep(now = new Date()) {
  const expired = await repo.destroyExpired(now);
  const grants = await repo.destroyDeadGrants();
  return { expired, grants };
}

/** Fire-and-forget sweep, throttled. Never throws. */
function maybeSweep() {
  const now = Date.now();
  if (now - lastRun < INTERVAL_MS) return;
  lastRun = now;
  sweep().catch((err) => console.error('OAuth sweep failed:', err));
}

module.exports = { sweep, maybeSweep };
