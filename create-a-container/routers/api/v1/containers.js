/**
 * /api/v1/sites/:siteId/containers — full CRUD and metadata helpers.
 * Mounted with mergeParams to access :siteId from the parent /sites router.
 */

const express = require('express');
const {
  Container,
  ContainerCollaborator,
  Service,
  HTTPService,
  TransportService,
  DnsService,
  Node,
  Site,
  ExternalDomain,
  Job,
  ResourceRequest,
  Setting,
  User,
  Volume,
  Sequelize,
  sequelize,
} = require('../../../models');
const { parseDockerRef, getImageConfig, extractImageMetadata } = require('../../../utils/docker-registry');
const { manageDnsRecords } = require('../../../utils/cloudflare-dns');
const { deleteVirtualMachine, withNetbox } = require('../../../utils/netbox');
const { executeGuest, EXEC_LEASE_SECONDS } = require('../../../utils/guest-exec');
const {
  computeContainerStatus,
  computeContainerStatuses,
  STATUS,
} = require('../../../utils/container-status');
const { apiAuth, asyncHandler, ok, created, ApiError } = require('../../../middlewares/api');

const router = express.Router({ mergeParams: true });

router.use(apiAuth);

/**
 * Convert the `environmentVars` request payload (an array of { key, value }
 * objects) into the JSON string stored on the container record, or null when
 * there are no valid vars. Keys/values are validated and normalized via
 * Container.normalizeEnvVars so only safe env var names are persisted (keys
 * containing `=`/NUL or non-primitive values are dropped at ingest time).
 * @param {Array<{key: string, value: *}>} environmentVars
 * @returns {string|null}
 */
function serializeUserEnvVars(environmentVars) {
  if (!Array.isArray(environmentVars)) return null;
  const flat = {};
  for (const e of environmentVars) {
    if (e && typeof e.key === 'string') flat[e.key] = e.value;
  }
  const normalized = Container.normalizeEnvVars(flat);
  return Object.keys(normalized).length > 0 ? JSON.stringify(normalized) : null;
}

// Omitted settings on an existing service stay unchanged. Disabling auth
// clears exceptions so re-enabling it cannot silently reopen public paths.
function normalizeServiceProxySettings(key, input, type, current) {
  if (type !== 'http') {
    if (input.authExceptions !== undefined) {
      throw new ApiError(400, 'invalid_service', 'Only HTTP services support authentication exceptions.');
    }
    return {};
  }
  const { authRequired = current?.authRequired ?? false } = input;
  if (![true, false, 'true', 'false'].includes(authRequired)) {
    throw new ApiError(400, 'invalid_service', 'authRequired must be a boolean.');
  }
  const required = authRequired === true || authRequired === 'true';
  const { authExceptions = required ? current?.authExceptions ?? [] : [] } = input;
  const error = HTTPService.authExceptionsError(authExceptions, required);
  if (error) {
    throw new ApiError(400, 'invalid_service', error, { [`services.${key}.authExceptions`]: error });
  }
  return { authRequired: required, authExceptions };
}

/**
 * Validate a single volume-attach entry from a create/update request. Returns
 * a normalized `{ name, mountPath, mode }` or throws ApiError. `hostPath` is
 * intentionally NOT accepted from clients — it is derived server-side from the
 * node storage's configured path by the create job (issue #421).
 * @param {*} v
 * @returns {{name: string, mountPath: string, mode: 'ro'|'rw'}}
 */
function normalizeVolumeAttach(v) {
  if (!v || typeof v !== 'object') {
    throw new ApiError(400, 'invalid_volume', 'Each volume must be an object');
  }
  const name = typeof v.name === 'string' ? v.name.trim() : '';
  if (!Volume.isValidName(name)) {
    throw new ApiError(
      400,
      'invalid_volume',
      'Volume name must be a safe path segment (letters, digits, dot, dash, underscore; no traversal or separators)',
    );
  }
  const rawMountPath = typeof v.mountPath === 'string' ? v.mountPath.trim() : '';
  // Reject provider delimiters/control chars/traversal, then compare in
  // canonical form so equivalent spellings can't corrupt config or bypass the
  // reserved-path check below.
  if (!Volume.isValidMountPath(rawMountPath)) {
    throw new ApiError(
      400,
      'invalid_volume',
      "Volume mountPath must be an absolute path with no delimiters (',' ':'), backslashes, whitespace, control characters, or '.'/'..' segments",
    );
  }
  const mountPath = Volume.canonicalizeMountPath(rawMountPath);
  // The name and mount point of the retired quick_and_dirty mount are reserved:
  // a user attach at either would collide with the backfilled built-in row that
  // records the legacy mount on pre-existing containers. Compared canonically.
  if (name === Volume.QUICK_AND_DIRTY_NAME) {
    throw new ApiError(400, 'invalid_volume', `Volume name '${name}' is reserved`);
  }
  if (mountPath === Volume.canonicalizeMountPath(Volume.QUICK_AND_DIRTY_MOUNT)) {
    throw new ApiError(
      400,
      'invalid_volume',
      `Volume mountPath '${mountPath}' is reserved`,
    );
  }
  const mode = v.mode === 'ro' ? 'ro' : v.mode === 'rw' ? 'rw' : null;
  if (!mode) {
    throw new ApiError(400, 'invalid_volume', "Volume mode must be 'ro' or 'rw'");
  }
  return { name, mountPath, mode };
}

/**
 * Serialize a Volume row for API responses.
 * @param {object} v
 */
function serializeVolume(v) {
  return {
    id: v.id,
    name: v.name,
    mountPath: v.mountPath,
    mode: v.mode,
    scope: v.scope,
    builtin: !!v.builtin,
    status: v.status,
    statusMessage: v.statusMessage ?? null,
    appliedAt: v.appliedAt ?? null,
  };
}

function normalizeDockerRef(ref) {
  if (ref.startsWith('http://') || ref.startsWith('https://') || ref.startsWith('git@')) return ref;
  let tag = 'latest';
  let imagePart = ref;
  const lastColon = ref.lastIndexOf(':');
  if (lastColon !== -1) {
    const potentialTag = ref.substring(lastColon + 1);
    if (!potentialTag.includes('/')) {
      tag = potentialTag;
      imagePart = ref.substring(0, lastColon);
    }
  }
  const parts = imagePart.split('/');
  let host = 'docker.io';
  let org = 'library';
  let image;
  if (parts.length === 1) {
    image = parts[0];
  } else if (parts.length === 2) {
    if (parts[0].includes('.') || parts[0].includes(':')) {
      host = parts[0];
      image = parts[1];
    } else {
      org = parts[0];
      image = parts[1];
    }
  } else {
    host = parts[0];
    image = parts[parts.length - 1];
    org = parts.slice(1, -1).join('/');
  }
  return `${host}/${org}/${image}:${tag}`;
}

/**
 * Load a site by id (typically `req.params.siteId`) or 404.
 * @param {*} siteId - Candidate site id; parsed as a base-10 integer.
 * @returns {Promise<object>} The Site instance.
 */
async function loadSite(siteId) {
  const site = await Site.findByPk(parseInt(siteId, 10));
  if (!site) throw new ApiError(404, 'site_not_found', 'Site not found');
  return site;
}

function serializeContainer(c, site, status) {
  const services = c.services || [];
  const ssh = services.find(
    (s) =>
      s.type === 'transport' &&
      s.transportService?.protocol === 'tcp' &&
      Number(s.internalPort) === 22,
  );
  const httpEntries = services
    .filter((s) => s.type === 'http')
    .map((s) => {
      const host =
        s.httpService?.externalHostname && s.httpService?.externalDomain?.name
          ? `${s.httpService.externalHostname}.${s.httpService.externalDomain.name}`
          : null;
      return { port: s.internalPort, externalUrl: host ? `https://${host}` : null };
    });
  const primaryHttp = httpEntries[0] || null;
  // Most recent proxy-reported access across this container's services
  // (see POST /api/v1/services/:id/last-access). Null = never accessed.
  const lastAccessedAt = services.reduce(
    (max, s) => (s.lastAccessedAt && (!max || s.lastAccessedAt > max) ? s.lastAccessedAt : max),
    null,
  );
  return {
    id: c.id,
    containerId: c.containerId,
    hostname: c.hostname,
    // Owner (the user who created the container). Surfaced so the admin
    // "all containers" view can show a User column; for the per-user list it
    // simply equals the requesting user.
    owner: c.username,
    // Additional users this container is shared with. Present on every
    // payload so consumers can render/manage sharing.
    collaborators: c.collaboratorNames(),
    ipv4Address: c.ipv4Address,
    macAddress: c.macAddress,
    // Live status computed from Proxmox + jobs + config (see utils/container-status).
    // Kept on every container payload so existing consumers remain non-breaking.
    status: status || STATUS.UNKNOWN,
    template: c.template,
    creationJobId: c.creationJobId,
    entrypoint: c.entrypoint,
    environmentVars: c.environmentVars ? JSON.parse(c.environmentVars) : {},
    nvidiaRequested: !!c.nvidiaRequested,
    sshPort: ssh?.transportService?.externalPort || null,
    sshHost: primaryHttp?.externalUrl ? new URL(primaryHttp.externalUrl).hostname : site?.externalIp,
    httpEntries,
    lastAccessedAt,
    nodeName: c.node ? c.node.name : null,
    nodeApiUrl: c.node ? c.node.apiUrl : null,
    volumes: (c.volumes || []).map(serializeVolume),
    services: services.map((s) => ({
      id: s.id,
      type: s.type,
      internalPort: s.internalPort,
      lastAccessedAt: s.lastAccessedAt ?? null,
      httpService: s.httpService
        ? {
            id: s.httpService.id,
            externalHostname: s.httpService.externalHostname,
            externalDomainId: s.httpService.externalDomainId,
            backendProtocol: s.httpService.backendProtocol,
            authRequired: s.httpService.authRequired,
            authExceptions: s.httpService.authExceptions,
            domain: s.httpService.externalDomain?.name,
          }
        : null,
      transportService: s.transportService
        ? {
            id: s.transportService.id,
            protocol: s.transportService.protocol,
            externalPort: s.transportService.externalPort,
          }
        : null,
      dnsService: s.dnsService
        ? { id: s.dnsService.id, recordType: s.dnsService.recordType, dnsName: s.dnsService.dnsName }
        : null,
    })),
    createdAt: c.createdAt,
  };
}

// Eager-load graph shared by every list/show route so status resolution needs
// no per-container queries and the serializer has the data it needs.
const CONTAINER_INCLUDE = [
  {
    association: 'services',
    include: [
      { association: 'httpService', include: [{ association: 'externalDomain' }] },
      { association: 'transportService' },
      { association: 'dnsService' },
    ],
  },
  // Full node record (incl. credentials) is required to query live Proxmox status.
  { association: 'node' },
  // Eager-load the create job so status resolution needs no per-container query.
  { association: 'creationJob' },
  // Users the container is shared with, for the serializer's `collaborators`.
  { association: 'collaborators' },
  // Volumes (bind mounts) for the serializer's `volumes`.
  { association: 'volumes' },
];

/**
 * Build the `where` clause for a container list query — the single arbiter of
 * what a list request may return. Scopes to the given site's nodes, narrows by
 * the supported query-string filters (`hostname`, `nodeId`, `user`), and
 * enforces ownership visibility, folding in shared containers.
 *
 * The `nodeId` filter is intersected with the site's own nodes so it can never
 * widen the result set beyond the site.
 *
 * `query.user` must be an array (callers capture `req.query` once and default
 * it with `query.user ??= []` — Express 5 re-parses req.query on each access;
 * clients send bracket notation, e.g. `user[0]=alice`, which the 'extended'
 * query parser coerces to an array). Empty -> the caller's own containers (the
 * default view). `*` -> everything the caller may see: every container on the
 * site for admins, their own plus any shared with them for non-admins. A list
 * of names -> those owners for admins; for non-admins the same list
 * intersected with what they may see (own plus shared), so a non-admin can
 * surface a sharer's containers by filtering on that username but can never
 * widen their visibility.
 *
 * @param {object} query - req.query
 * @param {number[]} nodeIds - IDs of the nodes belonging to the site
 * @param {object} session - req.session ({ user, isAdmin })
 * @returns {object} Sequelize where clause
 */
function buildContainerListWhere(query, nodeIds, session) {
  const where = { nodeId: nodeIds };
  if (query.hostname) where.hostname = query.hostname;
  if (query.nodeId) {
    const nodeId = parseInt(query.nodeId, 10);
    // Restrict to the requested node only when it belongs to this site;
    // otherwise force an empty result rather than leaking other sites' nodes.
    where.nodeId = Number.isInteger(nodeId) && nodeIds.includes(nodeId) ? nodeId : -1;
  }

  const names = Array.isArray(query.user)
    ? query.user
    : (typeof query.user === 'string' ? [query.user] : []);
  // An explicit `*` means "everything I'm allowed to see": all owners for
  // admins, own + shared for non-admins. Absent/empty defaults to just the
  // caller's own containers — shared containers surface when you filter by the
  // sharer's username (see the share dialog copy).
  const wantsAll = names.includes('*');

  if (session.isAdmin) {
    if (wantsAll) return where; // every owner on the site
    if (names.length === 0) {
      where.username = session.user; // default: own only
      return where;
    }
    where.username = names; // specific owners
    return where;
  }
  // Non-admins may never see beyond their own containers plus shared ones.
  const visible = visibleToClauses(session.user);
  if (wantsAll) {
    where[Sequelize.Op.or] = visible; // own + shared
    return where;
  }
  if (names.length === 0) {
    where.username = session.user; // default: own only
    return where;
  }
  // Intersect the requested owners with what the caller may see, so filtering
  // by a sharer's username surfaces the containers they shared.
  where[Sequelize.Op.and] = [{ [Sequelize.Op.or]: visible }, { username: names }];
  return where;
}

/**
 * The owner-or-shared visibility rule, as a fragment of Sequelize clauses to
 * OR together: a container is visible to a user if they own it or it has been
 * shared with them. This is the single source of that rule, consumed by both
 * the list query (`buildContainerListWhere`) and the single-container loader
 * (`loadContainerForSession`).
 *
 * The shared set is expressed as an `IN (SELECT …)` subquery so the whole
 * visibility check resolves inside the caller's query — a single round trip —
 * instead of a separate lookup. (A plain JOIN on the eager-loaded
 * `collaborators` association would filter the joined rows and truncate the
 * serialized collaborator list, so a subquery is used.) It is built with the
 * dialect's query generator so identifier quoting and value escaping stay
 * correct across sqlite/mysql/postgres; selectQuery emits a trailing ';' which
 * is invalid inside IN (…), hence the slice.
 * @param {string} username - The requesting user's uid.
 * @returns {object[]} Clauses to OR together (own + shared).
 */
function visibleToClauses(username) {
  const shared = sequelize.dialect.queryGenerator
    .selectQuery(
      ContainerCollaborator.getTableName(),
      { attributes: ['containerId'], where: { username } },
      ContainerCollaborator,
    )
    .slice(0, -1);
  return [{ username }, { id: { [Sequelize.Op.in]: Sequelize.literal(`(${shared})`) } }];
}

/**
 * Load a container by id scoped to a site and authorize the session against
 * it. View access is enforced in the query itself: a non-admin only ever loads
 * a container they own or one shared with them, so an unauthorized row never
 * comes back and the route 404s without leaking the existence of containers
 * the caller may not see. Manage access (owner/admin, for sharing/delete) is
 * checked in-app and returns 403 — the caller can already view the container,
 * so it leaks nothing new and tells a collaborator why they can't manage it.
 * @param {*} siteId - Candidate site id (typically `req.params.siteId`).
 * @param {*} containerId - Candidate container id (typically `req.params.id`).
 * @param {object} session - req.session ({ user, isAdmin }).
 * @param {object} [opts]
 * @param {boolean} [opts.requireManage=false] - Require owner/admin (sharing,
 *   delete). Fails with 403 rather than the looser view access.
 * @param {Array} [opts.include] - Override the eager-load graph.
 * @returns {Promise<{site: object, container: object}>}
 */
async function loadContainerForSession(siteId, containerId, session, { requireManage = false, include } = {}) {
  const site = await loadSite(siteId);
  const id = parseInt(containerId, 10);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(400, 'invalid_request', 'Container id must be a positive integer');
  }
  const where = { id };
  // Enforce view access in the query so an unauthorized container never loads.
  if (!session.isAdmin) {
    where[Sequelize.Op.or] = visibleToClauses(session.user);
  }
  const container = await Container.findOne({
    where,
    include: include || [{ association: 'node' }, { association: 'collaborators' }],
  });
  if (!container || !container.node || container.node.siteId !== site.id) {
    throw new ApiError(404, 'not_found', 'Container not found');
  }
  if (requireManage && !(session.isAdmin || container.canEdit(session.user))) {
    throw new ApiError(403, 'forbidden', 'Only the owner may manage this container');
  }
  return { site, container };
}

// Only these node outcomes may cross the API boundary. Transport exceptions can
// contain request bodies, credentials, or guest output.
const execErrors = new Map([
  ['exec_unavailable', [501, 'Guest execution is unavailable on this node']],
  ['exec_busy', [409, 'Another command is running in this guest']],
  ['exec_restart_required', [409, 'Restart the guest to enable command execution']],
  ['guest_not_running', [409, 'The guest is not running']],
  ['guest_identity_mismatch', [409, 'The running guest identity could not be verified']],
  ['guest_user_unavailable', [409, 'The command could not be run as the authenticated guest user']],
  ['exec_timeout', [504, 'Guest execution timed out']],
  ['exec_outcome_unknown', [502, 'The guest command outcome is unknown']],
]);

function readExecArgs(req) {
  if (!req.is('application/json')) throw new ApiError(415, 'invalid_request', 'Expected application/json');
  const argv = req.body?.argv;
  if (!Array.isArray(argv) || !argv.length || argv.length > 128 || Object.keys(req.body).length !== 1) {
    throw new ApiError(400, 'invalid_request', 'Expected an argv array containing 1 to 128 strings');
  }
  let bytes = 0;
  for (const arg of argv) {
    if (typeof arg !== 'string' || /[\u0000\uD800-\uDFFF]/u.test(arg)) {
      throw new ApiError(400, 'invalid_request', 'Each argument must be valid Unicode without NUL');
    }
    bytes += Buffer.byteLength(arg) + 1;
  }
  if (!argv[0] || bytes > 16384) {
    throw new ApiError(400, 'invalid_request', 'Expected a nonempty executable and at most 16384 bytes of arguments');
  }
  return argv;
}

router.post('/:id/exec', asyncHandler(async (req, res) => {
  const started = Date.now();
  const siteId = Number(req.params.siteId);
  const containerId = Number(req.params.id);
  const audit = {
    event: 'container.exec', callerUidNumber: null,
    siteId: Number.isSafeInteger(siteId) ? siteId : null,
    containerId: Number.isSafeInteger(containerId) ? containerId : null,
    startedAt: new Date(started).toISOString(),
  };
  res.set('Cache-Control', 'no-store');
  try {
    const caller = await User.findOne({ where: { uid: req.session.user }, attributes: ['uid', 'uidNumber'], raw: true });
    if (!Number.isSafeInteger(caller?.uidNumber)) throw new ApiError(403, 'forbidden', 'Unknown Manager account');
    audit.callerUidNumber = caller.uidNumber;
    if (![req.params.siteId, req.params.id].every(id => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))) {
      throw new ApiError(400, 'invalid_request', 'Site and container IDs must be positive integers');
    }
    const { site, container } = await loadContainerForSession(siteId, containerId, req.session, { requireManage: true });
    if (container.siteId !== site.id) throw new ApiError(404, 'not_found', 'Container not found');
    const argv = readExecArgs(req);
    audit.requestedGuestUser = caller.uid;
    if (container.node.nodeType !== 'proxmox') throw new ApiError(501, 'exec_unavailable', 'Guest execution is unavailable on this node');
    if (!container.containerId) throw new ApiError(409, 'guest_not_running', 'The guest has not been provisioned');
    const vmid = Number(container.containerId);
    if (!/^[1-9]\d*$/.test(container.containerId) || !Number.isSafeInteger(vmid)) {
      throw new ApiError(409, 'guest_identity_mismatch', 'The guest identity is incomplete');
    }
    const lease = await container.claimExecLease(EXEC_LEASE_SECONDS);
    if (!lease) throw new ApiError(409, 'exec_busy', execErrors.get('exec_busy')[1]);
    // executeGuest checks the live hostname and running state through the
    // node's API immediately before opening the guest console. No guest
    // address is accepted from the caller and this operation is never retried.
    let result;
    let keepLease = false;
    try {
      result = await executeGuest({
        node: container.node, vmid, hostname: container.hostname, argv, guestUser: caller.uid, leaseUntil: lease,
      });
    } catch (err) {
      const code = execErrors.has(err?.code) ? err.code : 'exec_outcome_unknown';
      // The command may still be running in the shared console session, so
      // let the lease expire instead of admitting the next exec now. The
      // guest-side time limits end it well before then.
      keepLease = code === 'exec_outcome_unknown';
      const [status, message] = execErrors.get(code);
      throw new ApiError(status, code, message);
    } finally {
      if (!keepLease) await container.releaseExecLease(lease);
    }
    const { guestUid, ...commandResult } = result;
    audit.outcome = 'exited';
    audit.guestUid = guestUid;
    audit.exitCode = commandResult.exitCode;
    return ok(res, commandResult);
  } catch (err) {
    const safe = err instanceof ApiError ? err : new ApiError(500, 'internal_error', 'Internal server error');
    audit.outcome = safe.code;
    throw safe;
  } finally {
    console.info(JSON.stringify({ ...audit, durationMs: Date.now() - started }));
  }
}));

/**
 * Whether an insert failure means a collaborator username has no matching
 * Users.uid row (foreign-key violation), as opposed to some other DB error.
 * @param {Error} err
 * @returns {boolean}
 */
function isUnknownUserError(err) {
  return err?.name === 'SequelizeForeignKeyConstraintError';
}

// GET /containers/metadata?image=...
router.get(
  '/metadata',
  asyncHandler(async (req, res) => {
    const { image } = req.query;
    if (!image || !image.trim()) throw new ApiError(400, 'invalid_request', 'image is required');
    const normalized = normalizeDockerRef(image.trim());
    const parsed = parseDockerRef(normalized);
    try {
      const config = await getImageConfig(parsed.registry, `${parsed.namespace}/${parsed.image}`, parsed.tag);
      return ok(res, extractImageMetadata(config));
    } catch (err) {
      if (err.message.includes('HTTP 404')) {
        throw new ApiError(404, 'image_not_found', 'Image not found in registry');
      }
      throw new ApiError(502, 'registry_error', err.message);
    }
  }),
);

// GET /containers/new — bootstrap data for the create form
router.get(
  '/new',
  asyncHandler(async (req, res) => {
    const site = await loadSite(req.params.siteId);
    // Any container creator (not just admins) can call this, so return only
    // the public fields. Full ExternalDomain rows include the Cloudflare
    // DNS-challenge credentials (cloudflareApiEmail/cloudflareApiKey).
    const externalDomains = (await site.getSortedExternalDomains()).map((d) => ({
      id: d.id,
      name: d.name,
      siteId: d.siteId ?? null,
    }));
    const nvidiaAvailable =
      (await Node.count({ where: { siteId: site.id, nvidiaAvailable: true } })) > 0;
    return ok(res, { siteId: site.id, externalDomains, nvidiaAvailable });
  }),
);

// GET /containers
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const site = await loadSite(req.params.siteId);
    const nodes = await Node.findAll({ where: { siteId: site.id }, attributes: ['id'] });
    const nodeIds = nodes.map((n) => n.id);
    // `user` filter backs the list page's User filter: omitted, it returns the
    // caller's own containers (the default); `user[0]=*` returns everything the
    // caller may see (all owners for admins; own + shared for non-admins);
    // `user[0]=<name>` selects specific owners. See buildContainerListWhere.
    // Express 5's req.query is a getter that re-parses on every access, so
    // capture it once — defaulting `req.query.user` directly would mutate a
    // throwaway object.
    const query = req.query;
    query.user ??= [];
    const where = buildContainerListWhere(query, nodeIds, req.session);
    const rows = await Container.findAll({ where, include: CONTAINER_INCLUDE });
    // Resolve live statuses for the whole page in one pass: one Proxmox snapshot
    // per node (shared), and no per-container DB queries (create job is loaded above).
    const statuses = await computeContainerStatuses(rows, Job);
    return ok(
      res,
      rows.map((c) => serializeContainer(c, site, statuses.get(c.id))),
    );
  }),
);

// GET /containers/:id
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { site, container: c } = await loadContainerForSession(
      req.params.siteId,
      req.params.id,
      req.session,
      { include: CONTAINER_INCLUDE },
    );
    const status = await computeContainerStatus({ container: c, Job });
    return ok(res, serializeContainer(c, site, status));
  }),
);

// POST /containers — create + service rows + creation job (single transaction)
router.post(
  '/',
  asyncHandler(async (req, res) => {
    const site = await loadSite(req.params.siteId);
    const t = await sequelize.transaction();
    try {
      let {
        hostname,
        template,
        customTemplate,
        services,
        environmentVars,
        entrypoint,
        nvidiaRequested,
        collaborators,
        volumes,
        username: bodyUsername,
      } = req.body || {};

      if (!hostname || !hostname.trim()) throw new ApiError(400, 'invalid_request', 'hostname is required');

      // Admins may specify a `username` to create the container on behalf of another user.
      // Non-admins may not specify a different username — that is a 403.
      let ownerUsername = req.session.user;
      if (bodyUsername !== undefined) {
        if (typeof bodyUsername !== 'string' || !bodyUsername.trim()) {
          throw new ApiError(400, 'invalid_request', 'username must be a non-empty string');
        }
        if (!req.session.isAdmin) {
          throw new ApiError(403, 'forbidden', 'only admins may create containers for other users');
        }
        ownerUsername = bodyUsername.trim();
      }

      // Contract: `collaborators`, when present, is an array of usernames.
      // Validated here so the insert below can trust its shape.
      collaborators ??= [];
      if (!Array.isArray(collaborators) || !collaborators.every((c) => typeof c === 'string')) {
        throw new ApiError(400, 'invalid_request', 'collaborators must be an array of usernames');
      }

      const wantsNvidia = !!nvidiaRequested;
      // Only the user-defined env vars are persisted on the container record;
      // NVIDIA and admin-defined system defaults are merged in at configure-time.
      const envVarsJson = serializeUserEnvVars(environmentVars);

      // Validate volume attachments up front so a bad entry fails before any
      // node selection or row creation. `hostPath` is derived by the create job.
      const requestedVolumes = volumes ?? [];
      if (!Array.isArray(requestedVolumes)) {
        throw new ApiError(400, 'invalid_request', 'volumes must be an array');
      }
      const normalizedVolumes = requestedVolumes.map(normalizeVolumeAttach);
      const seenMounts = new Set();
      const seenNames = new Set();
      for (const v of normalizedVolumes) {
        if (seenMounts.has(v.mountPath)) {
          throw new ApiError(400, 'invalid_volume', `Duplicate volume mountPath: ${v.mountPath}`);
        }
        if (seenNames.has(v.name)) {
          throw new ApiError(400, 'invalid_volume', `Duplicate volume name: ${v.name}`);
        }
        seenMounts.add(v.mountPath);
        seenNames.add(v.name);
      }

      const imageRef = template === 'custom' ? customTemplate?.trim() : template;
      if (!imageRef) throw new ApiError(400, 'invalid_request', 'template is required');
      const templateName = normalizeDockerRef(imageRef);

      // Select the least-loaded provisionable node in the site, balancing by
      // container count. A node is provisionable if it's a dummy node or a node
      // with full API configuration (apiUrl/tokenId/secret). This excludes
      // half-configured nodes that would only fail later in node.api(). Beyond
      // that, the NodeApi abstraction (`node.api()`) hides how a node is
      // provisioned.
      const nodeWhere = {
        siteId: site.id,
        ...Node.provisionableWhere(),
      };
      if (wantsNvidia) nodeWhere.nvidiaAvailable = true;
      const node = await Node.findOne({
        where: nodeWhere,
        include: [{ model: Container, as: 'containers', attributes: [], required: false }],
        attributes: {
          include: [[Sequelize.fn('COUNT', Sequelize.col('containers.id')), 'containerCount']],
        },
        group: ['Node.id'],
        order: [[Sequelize.fn('COUNT', Sequelize.col('containers.id')), 'ASC']],
        subQuery: false,
      });
      if (!node && wantsNvidia) {
        throw new ApiError(409, 'no_nvidia_node', 'No NVIDIA-capable nodes available in this site');
      }
      if (!node) throw new ApiError(409, 'no_node', 'No provisionable nodes available in this site (a node needs API access or must be a dummy node)');

      const container = await Container.create(
        {
          hostname,
          username: ownerUsername,
          template: templateName,
          nodeId: node.id,
          siteId: site.id,
          containerId: null,
          macAddress: null,
          ipv4Address: null,
          nvidiaRequested: wantsNvidia,
          environmentVars: envVarsJson,
          entrypoint: entrypoint && entrypoint.trim() ? entrypoint.trim() : null,
        },
        { transaction: t },
      );

      // Share with the requested collaborators (shape validated above). The
      // creator already owns the container, so they're skipped if listed.
      // Duplicates are absorbed by ignoreDuplicates (ON CONFLICT DO NOTHING /
      // INSERT OR IGNORE, which also covers repeats within the statement);
      // existence is enforced by the ContainerCollaborators.username ->
      // Users.uid foreign key, so an unknown username rolls back the whole
      // create rather than silently dropping a share. bulkCreate([]) is a no-op.
      try {
        await ContainerCollaborator.bulkCreate(
          collaborators
            .filter((username) => username !== container.username)
            .map((username) => ({ containerId: container.id, username })),
          { transaction: t, ignoreDuplicates: true },
        );
      } catch (err) {
        if (isUnknownUserError(err)) {
          throw new ApiError(404, 'user_not_found', 'One or more collaborators do not exist');
        }
        throw err;
      }

      // Persist requested volumes as `pending`. The create job derives each
      // hostPath from the node storage and blocks on Volume.status until the
      // site agent has created the directory (issue #421). hostPath is set to a
      // placeholder here and backfilled by the job.
      if (normalizedVolumes.length > 0) {
        await Volume.bulkCreate(
          normalizedVolumes.map((v) => ({
            containerId: container.id,
            name: v.name,
            // hostPath is derived by the create job from the node storage's
            // configured path; left null here.
            hostPath: null,
            mountPath: v.mountPath,
            mode: v.mode,
            scope: 'container',
            builtin: false,
            status: 'pending',
          })),
          { transaction: t },
        );
      }

      if (services && typeof services === 'object') {
        for (const key in services) {
          const svc = services[key];
          const { type, internalPort, externalHostname, externalDomainId, dnsName } = svc;
          if (!type || !internalPort) continue;
          let serviceType;
          let protocol = null;
          if (type === 'http' || type === 'https') serviceType = 'http';
          else if (type === 'srv') serviceType = 'dns';
          else {
            serviceType = 'transport';
            protocol = type;
          }
          const proxySettings = normalizeServiceProxySettings(key, svc, serviceType);
          const createdService = await Service.create(
            { containerId: container.id, type: serviceType, internalPort: parseInt(internalPort, 10) },
            { transaction: t },
          );
          if (serviceType === 'http') {
            if (!externalHostname || !externalDomainId) {
              throw new ApiError(400, 'invalid_service', 'HTTP services must have an externalHostname and externalDomainId');
            }
            await HTTPService.create(
              {
                serviceId: createdService.id,
                externalHostname,
                externalDomainId: parseInt(externalDomainId, 10),
                backendProtocol: type === 'https' ? 'https' : 'http',
                ...proxySettings,
              },
              { transaction: t },
            );
          } else if (serviceType === 'dns') {
            if (!dnsName) throw new ApiError(400, 'invalid_service', 'DNS services must have a dnsName');
            await DnsService.create(
              { serviceId: createdService.id, recordType: 'SRV', dnsName },
              { transaction: t },
            );
          } else {
            const externalPort = await TransportService.nextAvailablePortInRange(protocol, 2000, 65565, t);
            await TransportService.create(
              { serviceId: createdService.id, protocol, externalPort },
              { transaction: t },
            );
          }
        }
      }

      const job = await Job.create(
        {
          command: `node bin/create-container.js --container-id=${container.id}`,
          createdBy: req.session.user,
          status: 'pending',
        },
        { transaction: t },
      );
      await container.update({ creationJobId: job.id }, { transaction: t });
      await t.commit();
      return created(res, {
        containerId: container.id,
        jobId: job.id,
        hostname: container.hostname,
        // A create job was just enqueued and there is no Proxmox VMID yet, so the
        // live status resolver would report 'creating' — return it directly.
        status: STATUS.CREATING,
      });
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }),
);

// PUT /containers/:id — service add/delete + env/entrypoint changes + optional restart job.
// Owner/admin only; collaborators get a read-only view of a shared container.
router.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const { site, container } = await loadContainerForSession(
      req.params.siteId,
      req.params.id,
      req.session,
      { requireManage: true },
    );

    const { services, environmentVars, entrypoint, username: bodyUsername } = req.body || {};
    const volumesInput = req.body?.volumes;
    const forceRestart = req.body?.restart === true || req.body?.restart === 'true';
    // Whether the request actually carries an env/entrypoint edit. Presence of
    // the key — not just a truthy value — is what distinguishes "omitted (leave
    // as-is)" from "explicitly cleared". This is the single source of truth for
    // deciding whether to touch these fields, so a request that only mutates
    // volumes (with or without `restart: true`) never clobbers saved
    // env/entrypoint. `environmentVars: []`/`null` and `entrypoint: null`/'' are
    // still honored as explicit clears because the key is present.
    const body = req.body || {};
    const envProvided = Object.prototype.hasOwnProperty.call(body, 'environmentVars');
    const entrypointProvided = Object.prototype.hasOwnProperty.call(body, 'entrypoint');

    // Validate volume attach/detach entries up front. Attach entries are
    // `{ name, mountPath, mode }`; detach entries are `{ id, detach: true }`.
    let volumeAttaches = [];
    let volumeDetachIds = [];
    if (volumesInput !== undefined) {
      if (!Array.isArray(volumesInput)) {
        throw new ApiError(400, 'invalid_request', 'volumes must be an array');
      }
      for (const v of volumesInput) {
        if (v && (v.detach === true || v.detach === 'true')) {
          // Strict parse: `Number('12garbage')` is NaN, unlike parseInt which
          // would accept the numeric prefix and could detach the wrong volume.
          const id = typeof v.id === 'number' ? v.id : Number(v.id);
          if (!Number.isInteger(id) || id <= 0) {
            throw new ApiError(400, 'invalid_volume', 'Detach requires a numeric volume id');
          }
          volumeDetachIds.push(id);
        } else {
          volumeAttaches.push(normalizeVolumeAttach(v));
        }
      }
      // Reject duplicate names/mount points within the request (both normalized
      // to their canonical form) so a single update can't create two rows that
      // violate the (containerId, name)/(containerId, mountPath) unique indexes.
      const seenNames = new Set();
      const seenMounts = new Set();
      for (const a of volumeAttaches) {
        if (seenNames.has(a.name)) {
          throw new ApiError(400, 'invalid_volume', `Duplicate volume name: ${a.name}`);
        }
        if (seenMounts.has(a.mountPath)) {
          throw new ApiError(400, 'invalid_volume', `Duplicate volume mountPath: ${a.mountPath}`);
        }
        seenNames.add(a.name);
        seenMounts.add(a.mountPath);
      }
      // Reject an attach that collides with an existing volume the same request
      // isn't detaching (canonical mount comparison catches equivalent paths).
      if (volumeAttaches.length > 0) {
        const existing = await Volume.findAll({ where: { containerId: container.id } });
        const detachSet = new Set(volumeDetachIds);
        for (const e of existing) {
          if (detachSet.has(e.id)) continue;
          const eMount = Volume.canonicalizeMountPath(e.mountPath);
          if (seenNames.has(e.name)) {
            throw new ApiError(409, 'volume_exists', `A volume named '${e.name}' is already attached`);
          }
          if (eMount && seenMounts.has(eMount)) {
            throw new ApiError(409, 'volume_exists', `A volume is already mounted at '${eMount}'`);
          }
        }
      }
    }

    // Admins may transfer ownership to another active user by passing `username`.
    let newOwnerUsername = null;
    if (bodyUsername !== undefined) {
      if (typeof bodyUsername !== 'string' || !bodyUsername.trim()) {
        throw new ApiError(400, 'invalid_request', 'username must be a non-empty string');
      }
      if (!req.session.isAdmin) {
        throw new ApiError(403, 'forbidden', 'only admins may reassign container ownership');
      }
      newOwnerUsername = bodyUsername.trim();
      if (newOwnerUsername !== container.username) {
        const newOwner = await User.findOne({ where: { uid: newOwnerUsername }, attributes: ['status'] });
        if (!newOwner) {
          throw new ApiError(404, 'user_not_found', `User "${newOwnerUsername}" does not exist`);
        }
        if (newOwner.status !== 'active') {
          throw new ApiError(422, 'user_inactive', `User "${newOwnerUsername}" is not active`);
        }
      }
    }

    // Only recompute env/entrypoint when the request actually carried the key;
    // an omitted field is preserved (never cleared), so a volumes-only or
    // restart-only request leaves them untouched.
    let envVarsJson = container.environmentVars;
    if (envProvided) {
      envVarsJson = Array.isArray(environmentVars) ? serializeUserEnvVars(environmentVars) : null;
    }
    const newEntrypoint = entrypointProvided
      ? entrypoint && entrypoint.trim()
        ? entrypoint.trim()
        : null
      : container.entrypoint;
    const previousOwner = container.username;
    const ownerChanged = newOwnerUsername !== null && newOwnerUsername !== previousOwner;
    const envChanged = envProvided && container.environmentVars !== envVarsJson;
    const entrypointChanged = entrypointProvided && container.entrypoint !== newEntrypoint;
    const volumesChanged = volumeAttaches.length > 0 || volumeDetachIds.length > 0;
    // Never restart implicitly (issue #449): a restart job is enqueued only
    // when the caller explicitly asks for one. Saved env/entrypoint changes
    // are applied by reconfigure-container.js on the next restart.
    //
    // Volume changes are different: the migration reconciler is one-time, so an
    // attach/detach on an already-provisioned container would otherwise only
    // write DB rows and never derive host paths, wait on the readiness barrier,
    // or set mpN. So a volume mutation on a provisioned container ALWAYS enqueues
    // a reconfigure job (which does exactly that) even without `restart: true`.
    const needsReconfigureJob =
      !!container.containerId && (forceRestart || volumesChanged);

    let restartJob = null;
    const dnsWarnings = [];
    await sequelize.transaction(async (t) => {
      if (envChanged || entrypointChanged || ownerChanged) {
        await container.update(
          {
            ...(envChanged || entrypointChanged ? { environmentVars: envVarsJson, entrypoint: newEntrypoint } : {}),
            ...(ownerChanged ? { username: newOwnerUsername } : {}),
          },
          { transaction: t },
        );
      }
      if (ownerChanged) {
        // The new owner no longer needs a sharing grant on their own container.
        await ContainerCollaborator.destroy({
          where: { containerId: container.id, username: newOwnerUsername },
          transaction: t,
        });
        // Resource requests are keyed by (site, hostname, owner); move them so
        // approved resources keep following the container.
        await ResourceRequest.update(
          { username: newOwnerUsername },
          {
            where: {
              siteId: site.id,
              hostname: container.hostname,
              username: previousOwner,
              status: { [Sequelize.Op.in]: ['pending', 'approved'] },
            },
            transaction: t,
          },
        );
      }
      if (needsReconfigureJob) {
        restartJob = await Job.create(
          {
            command: `node bin/reconfigure-container.js --container-id=${container.id}`,
            createdBy: req.session.user,
            status: 'pending',
          },
          { transaction: t },
        );
      }

      if (services && typeof services === 'object') {
        const deletedHttp = [];
        for (const key in services) {
          const { id, deleted } = services[key];
          if ((deleted === true || deleted === 'true') && id) {
            const svc = await Service.findOne({
              where: { id: parseInt(id, 10), containerId: container.id },
              include: [
                {
                  model: HTTPService,
                  as: 'httpService',
                  include: [{ model: ExternalDomain, as: 'externalDomain' }],
                },
              ],
              transaction: t,
            });
            if (svc?.httpService?.externalDomain) {
              deletedHttp.push({
                externalHostname: svc.httpService.externalHostname,
                ExternalDomain: svc.httpService.externalDomain,
              });
            }
            await Service.destroy({
              where: { id: parseInt(id, 10), containerId: container.id },
              transaction: t,
            });
          }
        }
        for (const key in services) {
          const { id, deleted } = services[key];
          if (deleted === true || deleted === 'true' || !id) continue;
          const svc = await Service.findOne({
            where: { id: parseInt(id, 10), containerId: container.id },
            include: [{ model: HTTPService, as: 'httpService' }],
            transaction: t,
          });
          if (!svc) throw new ApiError(400, 'invalid_service', 'Unknown service for this container.');
          const proxySettings = normalizeServiceProxySettings(key, services[key], svc.type, svc.httpService);
          if (svc.httpService) await svc.httpService.update(proxySettings, { transaction: t });
        }
        const newHttp = [];
        for (const key in services) {
          const { id, deleted, type, internalPort, externalHostname, externalDomainId, dnsName } = services[key];
          if (deleted === true || deleted === 'true' || id || !type || !internalPort) continue;
          const serviceType =
            type === 'srv' ? 'dns' : type === 'http' || type === 'https' ? 'http' : 'transport';
          const protocol = serviceType === 'transport' ? type : null;
          const proxySettings = normalizeServiceProxySettings(key, services[key], serviceType);
          const createdService = await Service.create(
            { containerId: container.id, type: serviceType, internalPort: parseInt(internalPort, 10) },
            { transaction: t },
          );
          if (serviceType === 'http') {
            await HTTPService.create(
              {
                serviceId: createdService.id,
                externalHostname,
                externalDomainId,
                backendProtocol: type === 'https' ? 'https' : 'http',
                ...proxySettings,
              },
              { transaction: t },
            );
            const domain = await ExternalDomain.findByPk(parseInt(externalDomainId, 10), { transaction: t });
            if (domain) newHttp.push({ externalHostname, ExternalDomain: domain });
          } else if (serviceType === 'dns') {
            await DnsService.create(
              { serviceId: createdService.id, recordType: 'SRV', dnsName },
              { transaction: t },
            );
          } else {
            const externalPort = await TransportService.nextAvailablePortInRange(protocol, 2000, 65565);
            await TransportService.create(
              { serviceId: createdService.id, protocol, externalPort },
              { transaction: t },
            );
          }
        }
        if (deletedHttp.length > 0) {
          dnsWarnings.push(...(await manageDnsRecords(deletedHttp, site, 'delete')));
        }
        if (newHttp.length > 0) {
          dnsWarnings.push(...(await manageDnsRecords(newHttp, site, 'create')));
        }
      }

      // Volume attach/detach. New volumes are persisted `pending` (hostPath
      // derived, directory created, and mpN set on the next reconcile); detach
      // removes the row (retain-on-delete of the host directory is a node-side
      // concern — the row going away just stops future mounts). Built-in
      // volumes can't be detached through this path.
      if (volumeDetachIds.length > 0) {
        await Volume.destroy({
          where: { id: volumeDetachIds, containerId: container.id, builtin: false },
          transaction: t,
        });
      }
      if (volumeAttaches.length > 0) {
        await Volume.bulkCreate(
          volumeAttaches.map((v) => ({
            containerId: container.id,
            name: v.name,
            hostPath: null,
            mountPath: v.mountPath,
            mode: v.mode,
            scope: 'container',
            builtin: false,
            status: 'pending',
          })),
          { transaction: t },
        );
      }
    });

    // Keep the Proxmox tag in sync with the owner — create-container.js tags
    // the LXC with `container.username`, so a reassignment must update it too.
    // Best-effort: the NodeApi abstraction (`node.api()`) hides the provider,
    // and a tag mismatch is cosmetic, so failures are logged rather than fatal.
    if (ownerChanged && container.containerId) {
      try {
        const api = await container.node.api();
        await api.updateLxcConfig(container.node.name, container.containerId, {
          tags: newOwnerUsername,
        });
      } catch (err) {
        console.log(`Node-side tag update skipped or failed: ${err.message}`);
      }
    }

    // env/entrypoint changes still take effect only on the next restart when no
    // job was enqueued. Volume changes on a provisioned container always enqueue
    // a job above, so they are never "pending"; on an unprovisioned container
    // they apply at create time.
    const pendingRestart = !restartJob && (envChanged || entrypointChanged);
    const message = restartJob
      ? volumesChanged && !forceRestart
        ? 'Applying volume changes — the container will restart to mount them'
        : 'Container is restarting'
      : pendingRestart
        ? 'Container updated — changes take effect on the next restart'
        : ownerChanged
          ? `Ownership transferred to ${newOwnerUsername}`
          : 'Container updated';
    return ok(res, {
      containerId: container.id,
      jobId: restartJob ? restartJob.id : null,
      dnsWarnings,
      pendingRestart,
      message,
    });
  }),
);

// DELETE /containers/:id
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    // Deleting is owner/admin only; collaborators may use but not destroy a
    // shared container (requireManage -> 403 for a viewer who isn't the owner).
    const { site, container } = await loadContainerForSession(
      req.params.siteId,
      req.params.id,
      req.session,
      {
        requireManage: true,
        include: [
          { association: 'node' },
          { association: 'collaborators' },
          {
            association: 'services',
            include: [{ association: 'httpService', include: [{ association: 'externalDomain' }] }],
          },
        ],
      },
    );
    const node = container.node;
    let dnsWarnings = [];
    const httpServices = (container.services || [])
      .filter((s) => s.httpService?.externalDomain)
      .map((s) => ({
        externalHostname: s.httpService.externalHostname,
        ExternalDomain: s.httpService.externalDomain,
      }));
    if (httpServices.length > 0) {
      dnsWarnings = await manageDnsRecords(httpServices, site, 'delete');
    }
    // Delete the backing VM through the node's API. The NodeApi abstraction
    // (`node.api()`) hides the provider; a dummy node simply no-ops here. We
    // only attempt this when the container was actually provisioned (has a
    // VMID/containerId).
    if (container.containerId) {
      try {
        const api = await node.api();
        const config = await api.lxcConfig(node.name, container.containerId);
        if (config.hostname && config.hostname !== container.hostname) {
          throw new ApiError(
            409,
            'hostname_mismatch',
            `Hostname mismatch (DB: ${container.hostname} vs Proxmox: ${config.hostname}). Delete aborted.`,
          );
        }
        await api.deleteContainer(node.name, container.containerId, true, true);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        console.log(`Node-side deletion skipped or failed: ${err.message}`);
      }
    }
    // Sharing grants are removed by the database via the containerId foreign
    // key's ON DELETE CASCADE. Volume rows cascade too, but their host
    // directories are RETAINED on the node — the agent only ever creates
    // directories, never removes them, so a later create on the same hostname
    // reattaches the existing data (issue #421 (g)). Reclamation of orphaned
    // directories is out of scope (no automatic GC).
    await container.destroy();

    // Remove the VM from NetBox if the integration is configured
    await withNetbox(Setting, (baseUrl, token) =>
      deleteVirtualMachine(baseUrl, token, container.hostname),
    );

    return ok(res, { deleted: true, dnsWarnings });
  }),
);

// GET /containers/:id/collaborators — list users a container is shared with.
// Visible to anyone who can access the container (owner, collaborator, admin).
router.get(
  '/:id/collaborators',
  asyncHandler(async (req, res) => {
    // The loader already eager-loads `collaborators`, so no second query.
    const { container } = await loadContainerForSession(req.params.siteId, req.params.id, req.session);
    return ok(res, { collaborators: container.collaboratorNames() });
  }),
);

// POST /containers/:id/collaborators — share with another user (owner/admin).
// Body: { username }. Idempotent: sharing with an existing collaborator is a
// no-op that returns the current list. 404 user_not_found if the username
// doesn't exist (enforced by the Users.uid foreign key).
router.post(
  '/:id/collaborators',
  asyncHandler(async (req, res) => {
    const { container } = await loadContainerForSession(req.params.siteId, req.params.id, req.session, {
      requireManage: true,
    });
    // Contract: `username` is a required non-empty string; existence is
    // enforced by the Users.uid foreign key at insert (mapped to 404 below).
    const username = req.body?.username;
    if (typeof username !== 'string' || !username) {
      throw new ApiError(400, 'invalid_request', 'username must be a non-empty string');
    }
    if (username === container.username) {
      throw new ApiError(409, 'already_owner', `${username} already owns this container`);
    }
    try {
      const [collaborator, isNew] = await ContainerCollaborator.findOrCreate({
        where: { containerId: container.id, username },
      });
      // The eager load predates the insert; push the new row in place (the
      // association shares one array with dataValues) instead of re-querying.
      if (isNew) container.collaborators.push(collaborator);
    } catch (err) {
      if (isUnknownUserError(err)) {
        throw new ApiError(404, 'user_not_found', `User "${username}" does not exist`);
      }
      throw err;
    }
    return created(res, { collaborators: container.collaboratorNames() });
  }),
);

// DELETE /containers/:id/collaborators/:username — stop sharing (owner/admin).
router.delete(
  '/:id/collaborators/:username',
  asyncHandler(async (req, res) => {
    const { container } = await loadContainerForSession(req.params.siteId, req.params.id, req.session, {
      requireManage: true,
    });
    const removed = await ContainerCollaborator.destroy({
      where: { containerId: container.id, username: req.params.username },
    });
    if (!removed) throw new ApiError(404, 'not_found', 'Collaborator not found');
    // Splice the removed row out of the eager-loaded association in place (it
    // shares one array with dataValues; reassignment would desync them).
    const idx = container.collaborators.findIndex((c) => c.username === req.params.username);
    if (idx !== -1) container.collaborators.splice(idx, 1);
    return ok(res, { collaborators: container.collaboratorNames() });
  }),
);

module.exports = router;
// Exported for unit tests (containers.serialize.test.js).
module.exports.serializeContainer = serializeContainer;
module.exports.serializeVolume = serializeVolume;
module.exports.normalizeVolumeAttach = normalizeVolumeAttach;
