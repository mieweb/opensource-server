#!/usr/bin/env node
/**
 * idle-sweep.js — stop containers idle longer than their idleTime (#527).
 *
 * Usage:
 *   node bin/idle-sweep.js [--dry-run]            run a sweep (job-runner)
 *   node bin/idle-sweep.js --enqueue [--dry-run]  queue a sweep Job unless one
 *                                                 is pending/running (systemd timer)
 *
 * Reports without stopping when --dry-run is set or the idle_shutdown_enabled
 * setting is off. Exit code 1 when any stop failed (the job shows as failed).
 */

const path = require('path');
const db = require(path.join(__dirname, '..', 'models'));
const { parseArgs } = require(path.join(__dirname, '..', 'utils', 'cli'));
const idleShutdown = require(path.join(__dirname, '..', 'resources', 'idle-shutdown', 'service'));

const fmtTime = (d) => (d ? new Date(d).toISOString() : 'n/a');
const label = (e) => `#${e.id} ${e.hostname} (owner ${e.username}, site ${e.siteId})`;

function printReport(result) {
  if (!result.enabled) {
    console.log('Idle shutdown is disabled (Settings > Idle shutdown): reporting only.');
  } else if (result.dryRun) {
    console.log('Dry run: reporting only.');
  }
  const verb = result.dryRun ? 'WOULD STOP' : 'STOPPED';

  for (const e of result.stopped) {
    console.log(`${verb}  ${label(e)}: ${e.reason}, last activity ${fmtTime(e.lastActivityAt)}`);
  }
  for (const e of result.failed) {
    console.log(`FAILED  ${label(e)}: ${e.error}`);
  }
  for (const e of result.skipped) {
    console.log(`SKIPPED ${label(e)}: ${e.reason}`);
  }

  console.log(
    `Evaluated ${result.evaluated}: ${result.stopped.length} ${verb.toLowerCase()}, ` +
      `${result.failed.length} failed, ${result.skipped.length} skipped.`,
  );
  for (const [owner, entries] of Object.entries(result.byOwner)) {
    console.log(`Owner ${owner}: ${entries.map((e) => e.hostname).join(', ')}`);
  }
}

async function main() {
  const args = parseArgs();
  const dryRun = args['dry-run'] === true;

  if (args.enqueue) {
    const { enqueued, job } = await idleShutdown.enqueueSweep({ dryRun });
    console.log(enqueued ? `Enqueued idle sweep job ${job.id}` : `Idle sweep job ${job.id} already ${job.status}`);
    return 0;
  }

  const result = await idleShutdown.sweep({ dryRun });
  printReport(result);
  return result.failed.length > 0 ? 1 : 0;
}

main()
  .then(async (code) => {
    await db.sequelize.close();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error('Idle sweep failed:', err);
    await db.sequelize.close().catch(() => {});
    process.exit(1);
  });
