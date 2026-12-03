/**
 * DB-backed sweep tests against a dummy node: the real repository, live-status
 * resolver (DummyApi.clusterResources) and stop path, with no hypervisor.
 */

const { resetDb, closeDb } = require('../../../tests/helpers/db');
const { Site, Node, Container, Service, Job, ResourceRequest, Setting } = require('../../../models');
const DummyApi = require('../../../utils/dummy-api');
const { sweep, enqueueSweep, SWEEP_COMMAND } = require('../service');

const HOUR = 60 * 60 * 1000;
const hoursAgo = (h) => new Date(Date.now() - h * HOUR);

describe('idle sweep', () => {
  let site;
  let node;
  let vmid = 100;

  beforeAll(async () => {
    await resetDb();
    site = await Site.create({ name: 's', internalDomain: 's.test' });
    node = await Node.create({ siteId: site.id, name: 'n1', nodeType: 'dummy' });
  });

  beforeEach(async () => {
    await Service.destroy({ where: {} });
    await Container.destroy({ where: {} });
    await ResourceRequest.destroy({ where: {} });
    await Job.destroy({ where: {} });
    await Setting.set(Setting.IDLE_SHUTDOWN_ENABLED, 'true');
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(closeDb);

  const makeContainer = async (hostname, { createdHoursAgo = 100, accessedHoursAgo, username = 'alice', ...rest } = {}) => {
    vmid += 1;
    const container = await Container.create({
      hostname,
      username,
      nodeId: node.id,
      siteId: site.id,
      containerId: String(vmid),
      createdAt: hoursAgo(createdHoursAgo),
      ...rest,
    });
    if (accessedHoursAgo !== undefined) {
      await Service.create({
        containerId: container.id,
        type: 'http',
        internalPort: 80,
        lastAccessedAt: hoursAgo(accessedHoursAgo),
      });
    }
    return container;
  };

  const approveIdleTime = (hostname, value, username = 'alice') =>
    ResourceRequest.create({
      siteId: site.id, hostname, username, resourceType: 'idleTime', value,
      status: 'approved', reviewedAt: new Date(),
    });

  const hostnames = (entries) => entries.map((e) => e.hostname).sort();

  test('stops idle containers and records why, when and by whom', async () => {
    const idle = await makeContainer('idle', { accessedHoursAgo: 80 });
    const result = await sweep();

    expect(result).toMatchObject({ enabled: true, dryRun: false, evaluated: 1, failed: [] });
    expect(hostnames(result.stopped)).toEqual(['idle']);
    await idle.reload();
    expect(idle).toMatchObject({ stoppedReason: 'idle', stoppedBy: 'system' });
    expect(idle.stoppedAt).toBeInstanceOf(Date);
  });

  test('keeps active, young, recently started and exempt containers running', async () => {
    await makeContainer('active', { accessedHoursAgo: 5 });
    await makeContainer('young', { createdHoursAgo: 10 });
    await makeContainer('restarted', { accessedHoursAgo: 400, startedAt: hoursAgo(1) });
    await makeContainer('exempt', { createdHoursAgo: 1000 });
    await approveIdleTime('exempt', 0);

    const result = await sweep();
    expect(result.stopped).toEqual([]);
    expect(hostnames(result.skipped)).toEqual(['active', 'exempt', 'restarted', 'young']);
    expect(result.skipped.find((e) => e.hostname === 'exempt').reason).toBe('exempt (idleTime = never)');
  });

  test('honors a shorter approved idleTime', async () => {
    await makeContainer('short', { accessedHoursAgo: 10 });
    await approveIdleTime('short', 8);
    expect(hostnames((await sweep()).stopped)).toEqual(['short']);
  });

  test('skips containers that are not running', async () => {
    await makeContainer('already', { accessedHoursAgo: 500, stoppedAt: hoursAgo(1), stoppedReason: 'manual' });
    const result = await sweep();
    expect(result.stopped).toEqual([]);
    expect(result.skipped).toEqual([expect.objectContaining({ hostname: 'already', reason: 'not running (offline)' })]);
  });

  test('a second sweep leaves an idle-stopped container alone', async () => {
    await makeContainer('idle', { accessedHoursAgo: 80 });
    await sweep();
    const second = await sweep();
    expect(second.stopped).toEqual([]);
    expect(second.skipped[0].reason).toBe('not running (offline)');
  });

  test('logs and skips a failed stop, then carries on', async () => {
    const broken = await makeContainer('broken', { accessedHoursAgo: 80 });
    await makeContainer('fine', { accessedHoursAgo: 80 });
    jest.spyOn(DummyApi.prototype, 'stopLxc').mockRejectedValueOnce(new Error('node unreachable'));

    const result = await sweep();
    expect(result.failed).toEqual([expect.objectContaining({ hostname: 'broken', error: 'node unreachable' })]);
    expect(hostnames(result.stopped)).toEqual(['fine']);
    expect((await broken.reload()).stoppedAt).toBeNull();
  });

  test('only reports while idle shutdown is disabled', async () => {
    await Setting.set(Setting.IDLE_SHUTDOWN_ENABLED, 'false');
    const idle = await makeContainer('idle', { accessedHoursAgo: 80 });
    const stopSpy = jest.spyOn(DummyApi.prototype, 'stopLxc');

    const result = await sweep();
    expect(result).toMatchObject({ enabled: false, dryRun: true });
    expect(hostnames(result.stopped)).toEqual(['idle']);
    expect(stopSpy).not.toHaveBeenCalled();
    expect((await idle.reload()).stoppedAt).toBeNull();
  });

  test('--dry-run reports without stopping even when enabled', async () => {
    const idle = await makeContainer('idle', { accessedHoursAgo: 80 });
    const result = await sweep({ dryRun: true });
    expect(result).toMatchObject({ enabled: true, dryRun: true });
    expect((await idle.reload()).stoppedAt).toBeNull();
  });

  test('groups stopped containers by owner', async () => {
    await makeContainer('a1', { accessedHoursAgo: 80 });
    await makeContainer('a2', { accessedHoursAgo: 90 });
    await makeContainer('b1', { accessedHoursAgo: 80, username: 'bob' });
    const { byOwner } = await sweep();
    expect(Object.keys(byOwner).sort()).toEqual(['alice', 'bob']);
    expect(hostnames(byOwner.alice)).toEqual(['a1', 'a2']);
  });

  describe('markStarted', () => {
    test('clears stop state and stamps startedAt', async () => {
      const c = await makeContainer('c', { stoppedAt: new Date(), stoppedReason: 'idle', stoppedBy: 'system' });
      await c.markStarted();
      await c.reload();
      expect(c).toMatchObject({ stoppedReason: null, stoppedAt: null, stoppedBy: null });
      expect(c.startedAt).toBeInstanceOf(Date);
    });
  });

  describe('enqueueSweep', () => {
    test('queues one sweep job and dedupes while it is pending or running', async () => {
      const first = await enqueueSweep();
      expect(first).toMatchObject({ enqueued: true });
      expect(first.job).toMatchObject({ command: SWEEP_COMMAND, status: 'pending', createdBy: 'system' });

      expect(await enqueueSweep({ dryRun: true })).toMatchObject({ enqueued: false, job: { id: first.job.id } });

      await first.job.update({ status: 'running' });
      expect((await enqueueSweep()).enqueued).toBe(false);

      await first.job.update({ status: 'success' });
      const next = await enqueueSweep({ dryRun: true });
      expect(next.enqueued).toBe(true);
      expect(next.job.command).toBe(`${SWEEP_COMMAND} --dry-run`);
    });
  });
});
