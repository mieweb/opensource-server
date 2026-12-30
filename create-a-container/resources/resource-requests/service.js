const repo = require('./repository');
const mailAccounts = require('../mailaccounts/service');
const { ResourceRequest } = require('../../models');
const { ApiError } = require('../../middlewares/api');

const { RESOURCE_DEFAULTS } = ResourceRequest;

/** idleTime value that exempts a container from idle shutdown. */
const IDLE_TIME_NEVER = 0;

// Hypervisor-backed capacity: requesting more than the default needs review,
// and approval reconfigures the container (so it must already be provisioned).
const CAPACITY_POLICY = {
  autoApprove: (value, defaultValue) => value <= defaultValue,
  reconfigures: true,
};

/**
 * How each resource type is reviewed and applied.
 *   autoApprove(value, default) - may a non-admin skip admin review?
 *   reconfigures - approval changes hypervisor config: it requires a
 *                  provisioned container and enqueues reconfigure-container.js.
 */
const RESOURCE_POLICIES = {
  memory: CAPACITY_POLICY,
  swap: CAPACITY_POLICY,
  cpus: CAPACITY_POLICY,
  rootfs: CAPACITY_POLICY,
  // Inverted: stopping sooner than the default frees resources, so 1..default
  // is self-service; longer, or 0 (never stop), needs review. Read by the idle
  // sweep rather than the hypervisor.
  idleTime: {
    autoApprove: (value, defaultValue) => value !== IDLE_TIME_NEVER && value <= defaultValue,
    reconfigures: false,
  },
};

// "closed" in the list filter is shorthand for every reviewed status.
const STATUS_FILTERS = {
  pending: ['pending'],
  approved: ['approved'],
  denied: ['denied'],
  closed: ['approved', 'denied'],
};

/** Admins always auto-approve; others per the resource type's policy. */
function shouldAutoApprove(isAdmin, resourceType, value) {
  if (isAdmin) return true;
  const policy = RESOURCE_POLICIES[resourceType];
  if (!policy) return false;
  return policy.autoApprove(value, RESOURCE_DEFAULTS[resourceType]);
}

/** Admins see every request; everyone else only their own. */
async function list(actor, { status, siteId } = {}) {
  return repo.findAll({
    username: actor.isAdmin ? undefined : actor.username,
    statuses: status ? STATUS_FILTERS[status] : undefined,
    siteId,
  });
}

async function countPending() {
  return repo.countPending();
}

/** Defaults overlaid with the latest approval per resource type. */
async function getEffectiveResources(siteId, hostname, username) {
  const approved = await repo.findApprovedResources(siteId, hostname, username);
  return { ...RESOURCE_DEFAULTS, ...approved };
}

async function getEffectiveResourcesFor(actor, { siteId, hostname, username }) {
  if (!actor.isAdmin && username !== actor.username) {
    throw new ApiError(403, 'forbidden', 'Cannot view resources for other users');
  }
  return getEffectiveResources(siteId, hostname, username);
}

/**
 * Effective idle-shutdown threshold in hours for a container (any object with
 * siteId/hostname/username, e.g. a Container row). IDLE_TIME_NEVER = exempt.
 */
async function getIdleTimeHours({ siteId, hostname, username }) {
  const { idleTime } = await getEffectiveResources(siteId, hostname, username);
  return idleTime;
}

/**
 * Enqueue a reconfigure job for each provisioned container with this identity,
 * unless the resource type isn't applied by the hypervisor. The job derives
 * the desired resources (defaults + approvals) itself.
 */
async function applyToExistingContainers({ siteId, hostname, username, resourceType }) {
  if (!RESOURCE_POLICIES[resourceType].reconfigures) return;
  const containers = await repo.findProvisionedContainers(siteId, hostname, username);
  for (const container of containers) {
    await repo.createJob({
      command: `node bin/reconfigure-container.js --container-id=${container.id}`,
      createdBy: 'system',
      status: 'pending',
    });
  }
}

async function create(actor, { siteId, hostname, resourceType, value, comment }) {
  const site = await repo.findSiteById(siteId);
  if (!site) throw new ApiError(404, 'site_not_found', 'Site not found');

  const autoApprove = shouldAutoApprove(actor.isAdmin, resourceType, value);
  const request = await repo.create({
    siteId: site.id,
    hostname,
    username: actor.username,
    resourceType,
    value,
    status: autoApprove ? 'approved' : 'pending',
    comment: comment || null,
    reviewedBy: autoApprove ? (actor.isAdmin ? actor.username : 'system') : null,
    reviewedAt: autoApprove ? new Date() : null,
  });

  if (autoApprove) await applyToExistingContainers(request);
  return request;
}

async function findPending(id) {
  const request = await repo.findById(id);
  if (!request) throw new ApiError(404, 'not_found', 'Request not found');
  if (request.status !== 'pending') {
    throw new ApiError(409, 'already_reviewed', 'Request has already been reviewed');
  }
  return request;
}

function review(request, actor, status, adminComment) {
  return request.update({
    status,
    reviewedBy: actor.username,
    reviewedAt: new Date(),
    adminComment: adminComment || null,
  });
}

async function approve(actor, id, { adminComment } = {}) {
  const request = await findPending(id);

  // Email account requests are applied by the mail-accounts service, in the
  // same transaction that marks them approved.
  if (request.mailAccountId) {
    return mailAccounts.approveAccountRequest(request, {
      reviewedBy: actor.username,
      reviewedAt: new Date(),
      adminComment: adminComment || null,
    });
  }

  if (RESOURCE_POLICIES[request.resourceType].reconfigures) {
    const provisioned = await repo.findProvisionedContainers(request.siteId, request.hostname, request.username);
    if (provisioned.length === 0) {
      throw new ApiError(
        422,
        'container_not_found',
        `No provisioned container found for '${request.hostname}' : cannot apply resource changes.`,
      );
    }
  }

  await review(request, actor, 'approved', adminComment);
  await applyToExistingContainers(request);
  return request;
}

async function deny(actor, id, { adminComment } = {}) {
  const request = await findPending(id);
  return review(request, actor, 'denied', adminComment);
}

module.exports = {
  RESOURCE_POLICIES,
  IDLE_TIME_NEVER,
  shouldAutoApprove,
  list,
  countPending,
  getEffectiveResources,
  getEffectiveResourcesFor,
  getIdleTimeHours,
  create,
  approve,
  deny,
};
