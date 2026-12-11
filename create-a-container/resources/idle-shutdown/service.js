const repo = require('./repository');
const resourceRequests = require('../resource-requests/service');
const { Container } = require('../../models');
const { STATUS } = require('../../utils/container-status');

const HOUR_MS = 60 * 60 * 1000;
const STOP_TIMEOUT_MS = 60 * 1000;
const STOPPED_BY = 'system';
const SWEEP_COMMAND = 'node bin/idle-sweep.js';

/**
 * Most recent sign of life: creation, the last manager start, or the last
 * proxied access to any of its services.
 */
function lastActivityAt(container) {
  const times = [
    container.createdAt,
    container.startedAt,
    ...(container.services || []).map((s) => s.lastAccessedAt),
  ]
    .filter(Boolean)
    .map((t) => new Date(t).getTime());
  return new Date(Math.max(...times));
}

/**
 * Apply the idle rule to one container. Pure, so the rule is unit-testable.
 * @returns {{ idle: boolean, lastActivityAt: Date|null, reason: string }}
 */
function evaluateIdle({ container, idleTimeHours, now }) {
  if (idleTimeHours === resourceRequests.IDLE_TIME_NEVER) {
    return { idle: false, lastActivityAt: null, reason: 'exempt (idleTime = never)' };
  }
  const last = lastActivityAt(container);
  const idleHours = (now.getTime() - last.getTime()) / HOUR_MS;
  const idle = idleHours > idleTimeHours;
  return {
    idle,
    lastActivityAt: last,
    reason: idle
      ? `idle ${Math.floor(idleHours)}h > ${idleTimeHours}h`
      : `active (idle ${Math.floor(idleHours)}h of ${idleTimeHours}h)`,
  };
}

function groupByOwner(entries) {
  const byOwner = Object.create(null);
  for (const entry of entries) {
    (byOwner[entry.username] ||= []).push(entry);
  }
  return byOwner;
}

async function stopContainer(container, clients) {
  const { node } = container;
  // One API client per node for the whole sweep.
  if (!clients.has(node.id)) clients.set(node.id, node.api());
  const client = await clients.get(node.id);
  const upid = await client.stopLxc(node.name, container.containerId);
  await client.waitForTask(node.name, upid, 2000, STOP_TIMEOUT_MS);
  await container.markStopped(Container.STOP_REASONS.IDLE, STOPPED_BY);
}

/**
 * Stop every running container idle longer than its effective idleTime.
 * Stop failures are recorded and skipped so one bad node can't block the rest.
 * Reports without stopping when dryRun is set or idle shutdown is disabled.
 *
 * @returns {Promise<{ enabled, dryRun, evaluated, stopped, failed, skipped, byOwner }>}
 *   `stopped` lists would-be stops in a dry run; `byOwner` groups `stopped`
 *   by owner for notifications (#528).
 */
async function sweep({ dryRun = false, now = new Date() } = {}) {
  const enabled = await repo.isIdleShutdownEnabled();
  const reportOnly = dryRun || !enabled;
  const containers = await repo.findProvisionedContainers();
  const statuses = await repo.findLiveStatuses(containers);
  const result = {
    enabled,
    dryRun: reportOnly,
    evaluated: containers.length,
    stopped: [],
    failed: [],
    skipped: [],
  };
  const clients = new Map();

  for (const container of containers) {
    const entry = {
      id: container.id,
      hostname: container.hostname,
      username: container.username,
      siteId: container.siteId,
    };
    const status = statuses.get(container.id);
    if (status !== STATUS.RUNNING) {
      result.skipped.push({ ...entry, reason: `not running (${status})` });
      continue;
    }

    const idleTimeHours = await resourceRequests.getIdleTimeHours(container);
    const verdict = evaluateIdle({ container, idleTimeHours, now });
    const detail = { ...entry, idleTimeHours, lastActivityAt: verdict.lastActivityAt, reason: verdict.reason };
    if (!verdict.idle) {
      result.skipped.push(detail);
      continue;
    }
    if (reportOnly) {
      result.stopped.push(detail);
      continue;
    }

    try {
      await stopContainer(container, clients);
      result.stopped.push(detail);
    } catch (err) {
      result.failed.push({ ...detail, error: err.message });
    }
  }

  result.byOwner = groupByOwner(result.stopped);
  return result;
}

/**
 * Queue a sweep for the job-runner unless one is already pending or running.
 * @returns {Promise<{ enqueued: boolean, job: object }>}
 */
async function enqueueSweep({ dryRun = false } = {}) {
  const active = await repo.findActiveJobByCommandPrefix(SWEEP_COMMAND);
  if (active) return { enqueued: false, job: active };
  const job = await repo.createJob({
    command: dryRun ? `${SWEEP_COMMAND} --dry-run` : SWEEP_COMMAND,
    createdBy: null,
    status: 'pending',
  });
  return { enqueued: true, job };
}

module.exports = {
  SWEEP_COMMAND,
  lastActivityAt,
  evaluateIdle,
  sweep,
  enqueueSweep,
};
