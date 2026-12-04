const request = require('supertest');
const { buildApp, bearer } = require('../../../../tests/helpers/app');
const { resetDb, closeDb, createUser, createApiKey } = require('../../../../tests/helpers/db');
const { Site, Node, Container, ContainerCollaborator } = require('../../../../models');

jest.mock('../../../../utils/guest-exec', () => ({ executeGuest: jest.fn() }));
const { executeGuest } = require('../../../../utils/guest-exec');

describe('POST container exec', () => {
  let app, site, otherSite, node, box, otherBox, owner, ownerKey, adminKey, viewerKey, audit;
  const argv = ['node', '--version'];
  const result = {
    stdout: Buffer.from([0, 255, 10]).toString('base64'),
    stderr: Buffer.from('guest diagnostic').toString('base64'),
    exitCode: 0, stdoutTruncated: false, stderrTruncated: false,
  };

  beforeAll(async () => {
    await resetDb();
    app = buildApp();
    const admin = await createUser({ admin: true });
    owner = await createUser();
    const viewer = await createUser();
    ({ plainKey: ownerKey } = await createApiKey(owner));
    ({ plainKey: adminKey } = await createApiKey(admin));
    ({ plainKey: viewerKey } = await createApiKey(viewer));
    site = await Site.create({ name: 'primary', internalDomain: 'one.test' });
    otherSite = await Site.create({ name: 'secondary', internalDomain: 'two.test' });
    node = await Node.create({ siteId: site.id, name: 'pve1', nodeType: 'proxmox' });
    box = await Container.create({
      siteId: site.id, nodeId: node.id, username: owner.uid, hostname: 'authorized',
      containerId: '701', macAddress: '02:00:00:00:00:01',
    });
    otherBox = await Container.create({
      siteId: site.id, nodeId: node.id, username: viewer.uid, hostname: 'another-owner',
      containerId: '702', macAddress: '02:00:00:00:00:02',
    });
    await ContainerCollaborator.create({ containerId: box.id, username: viewer.uid });
    // No guest SSH route or guest credential is configured.
  });

  beforeEach(() => {
    executeGuest.mockReset();
    executeGuest.mockResolvedValue(result);
    audit = jest.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => audit.mockRestore());
  afterAll(closeDb);

  function post(body, { key = ownerKey, guest = box.id, siteId = site.id } = {}) {
    const req = request(app).post(`/api/v1/sites/${siteId}/containers/${guest}/exec`);
    return (key ? req.set(...bearer(key)) : req).send(body);
  }

  test('runs a command in the authenticated guest with byte-exact streams and intact arguments', async () => {
    const args = ['echo', '', 'a b', '🦊', 'secret=$PATH; *'];
    const res = await post({ argv: args });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ data: result });
    expect(executeGuest).toHaveBeenCalledTimes(1);
    expect(executeGuest).toHaveBeenCalledWith({
      siteId: site.id, containerId: box.id, nodeName: node.name, vmid: 701,
      hostname: box.hostname, macAddress: box.macAddress, owner: owner.uid, argv: args,
    });
    const log = audit.mock.calls[0][0];
    expect(JSON.parse(log)).toMatchObject({
      event: 'container.exec', callerUidNumber: owner.uidNumber, siteId: site.id, containerId: box.id,
      startedAt: expect.any(String), durationMs: expect.any(Number), outcome: 'exited', exitCode: 0,
    });
    for (const secret of ['secret=', result.stdout, result.stderr, ownerKey]) expect(log).not.toContain(secret);
  });

  test('an authorized admin receives a nonzero exit and truncation as an ordinary result', async () => {
    const failed = { ...result, exitCode: 23, stderrTruncated: true };
    executeGuest.mockResolvedValue(failed);
    const res = await post({ argv }, { key: adminKey });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(failed);
  });

  test('denies anonymous callers, read-only collaborators, other owners and cross-site requests', async () => {
    expect((await post({ argv }, { key: null })).status).toBe(401);
    expect((await post({ argv }, { key: viewerKey })).status).toBe(403);
    expect((await post({ argv }, { guest: otherBox.id })).status).toBe(404);
    expect((await post({ argv }, { siteId: otherSite.id })).status).toBe(404);
    expect(executeGuest).not.toHaveBeenCalled();
    expect(audit.mock.calls.map(([line]) => JSON.parse(line).outcome)).toEqual(['forbidden', 'not_found', 'not_found']);
  });

  test('rejects bad or oversized arguments and attempts to select runner fields', async () => {
    for (const body of [
      {}, { argv: [] }, { argv: [''] }, { argv: 'ls' }, { argv: ['ls', 1] },
      { argv: ['ls', 'x\0y'] }, { argv: ['ls', '\ud800'] }, { argv: Array(129).fill('x') },
      { argv: ['x'.repeat(16384)] }, { argv, vmid: 702 }, { argv, user: 'root' },
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect((await post({ argv }, { guest: box.id + 'junk' })).status).toBe(400);
    expect((await post('argv=whoami')).status).toBe(415);
    expect(executeGuest).not.toHaveBeenCalled();
  });

  test('rejects unprovisioned guests, missing identities and unsupported nodes', async () => {
    const pending = await Container.create({ siteId: site.id, nodeId: node.id, username: owner.uid, hostname: 'pending' });
    expect((await post({ argv }, { guest: pending.id })).body.error.code).toBe('guest_not_running');
    await pending.update({ containerId: '710' });
    expect((await post({ argv }, { guest: pending.id })).body.error.code).toBe('guest_identity_mismatch');
    const dummy = await Node.create({ siteId: site.id, name: 'dummy1', nodeType: 'dummy' });
    await pending.update({ nodeId: dummy.id });
    expect((await post({ argv }, { guest: pending.id })).status).toBe(501);
    expect(executeGuest).not.toHaveBeenCalled();
  });

  test.each([
    ['exec_forbidden', 403], ['guest_not_running', 409], ['guest_identity_mismatch', 409], ['exec_unavailable', 501],
    ['exec_timeout', 504], ['exec_outcome_unknown', 502], ['ECONNRESET', 502],
  ])('maps runner failure %s without logging or returning raw diagnostics', async (code, status) => {
    executeGuest.mockRejectedValue(Object.assign(new Error('private diagnostic'), { code }));
    const res = await post({ argv });
    expect(res.status).toBe(status);
    const expectedCode = code === 'ECONNRESET' ? 'exec_outcome_unknown' : code;
    expect(res.body.error.code).toBe(expectedCode);
    expect(res.text).not.toContain('private diagnostic');
    expect(audit.mock.calls[0][0]).not.toContain('private diagnostic');
    expect(JSON.parse(audit.mock.calls[0][0]).outcome).toBe(expectedCode);
    expect(executeGuest).toHaveBeenCalledTimes(1);
  });
});
