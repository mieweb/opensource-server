/**
 * Integration tests for /api/v1/resource-requests — pin the wire contract
 * (manifesto §6 step 1): status codes, envelopes, auto-approval and the
 * reconfigure jobs enqueued on approval.
 */

const request = require('supertest');
const { buildApp, bearer } = require('../../../tests/helpers/app');
const { resetDb, closeDb, createUser, createApiKey } = require('../../../tests/helpers/db');
const { Site, Node, Container, Job, ResourceRequest } = require('../../../models');

const BASE = '/api/v1/resource-requests';

describe('/api/v1/resource-requests', () => {
  let app;
  let site;
  let node;
  let adminKey;
  let aliceKey;
  let bobKey;

  beforeAll(async () => {
    await resetDb();
    app = buildApp();
    const admin = await createUser({ uid: 'admin' }); // first user is auto-promoted to sysadmins
    const alice = await createUser({ uid: 'alice' });
    const bob = await createUser({ uid: 'bob' });
    adminKey = (await createApiKey(admin)).plainKey;
    aliceKey = (await createApiKey(alice)).plainKey;
    bobKey = (await createApiKey(bob)).plainKey;
    site = await Site.create({ name: 'test-site', internalDomain: 'test.internal' });
    node = await Node.create({ siteId: site.id, name: 'n1', nodeType: 'dummy' });
  });

  beforeEach(async () => {
    await ResourceRequest.destroy({ where: {} });
    await Container.destroy({ where: {} });
    await Job.destroy({ where: {} });
  });

  afterAll(closeDb);

  const as = (key) => ({
    get: (path) => request(app).get(`${BASE}${path}`).set(...bearer(key)),
    post: (path, body) => request(app).post(`${BASE}${path}`).set(...bearer(key)).send(body),
    put: (path, body) => request(app).put(`${BASE}${path}`).set(...bearer(key)).send(body),
  });

  const makeRequest = (fields) =>
    ResourceRequest.create({
      siteId: site.id,
      hostname: 'web',
      username: 'alice',
      resourceType: 'memory',
      value: 16384,
      status: 'pending',
      ...fields,
    });

  const makeContainer = (fields) =>
    Container.create({
      hostname: 'web',
      username: 'alice',
      nodeId: node.id,
      siteId: site.id,
      ...fields,
    });

  const reconfigureJobs = () => Job.findAll({ where: { createdBy: 'system' } });

  test('401 without credentials', async () => {
    const res = await request(app).get(BASE);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  describe('GET /', () => {
    test('serializes every request column plus the site', async () => {
      await makeRequest({});
      const res = await as(aliceKey).get('/');
      expect(Object.keys(res.body.data[0]).sort()).toEqual([
        'adminComment', 'comment', 'createdAt', 'hostname', 'id', 'mailAccountId', 'resourceType', 'reviewedAt',
        'reviewedBy', 'site', 'siteId', 'status', 'updatedAt', 'username', 'value',
      ]);
    });

    test('non-admins only see their own requests, with the site included', async () => {
      await makeRequest({ username: 'alice' });
      await makeRequest({ username: 'bob' });
      const res = await as(aliceKey).get('/');
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0]).toMatchObject({
        username: 'alice',
        site: { id: site.id, name: 'test-site' },
      });
    });

    test('admins see every request', async () => {
      await makeRequest({ username: 'alice' });
      await makeRequest({ username: 'bob' });
      const res = await as(adminKey).get('/');
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
    });

    test('filters by status, where "closed" means approved or denied', async () => {
      await makeRequest({ status: 'pending' });
      await makeRequest({ status: 'approved' });
      await makeRequest({ status: 'denied' });
      const pending = await as(adminKey).get('/?status=pending');
      expect(pending.body.data.map((r) => r.status)).toEqual(['pending']);
      const closed = await as(adminKey).get('/?status=closed');
      expect(closed.body.data.map((r) => r.status).sort()).toEqual(['approved', 'denied']);
    });

    test('filters by siteId', async () => {
      const other = await Site.create({ name: 'other', internalDomain: 'other.internal' });
      await makeRequest({});
      await makeRequest({ siteId: other.id });
      const res = await as(adminKey).get(`/?siteId=${other.id}`);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].siteId).toBe(other.id);
    });
  });

  describe('GET /count', () => {
    test('returns the global pending count to any authenticated user', async () => {
      await makeRequest({ username: 'bob' });
      await makeRequest({ username: 'bob', status: 'approved' });
      const res = await as(aliceKey).get('/count');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: { count: 1 } });
    });
  });

  describe('GET /effective/:siteId/:hostname/:username', () => {
    test('returns defaults merged with the latest approvals', async () => {
      await makeRequest({ status: 'approved', value: 16384, reviewedAt: new Date('2026-01-01') });
      await makeRequest({ status: 'pending', resourceType: 'cpus', value: 16 });
      const res = await as(aliceKey).get(`/effective/${site.id}/web/alice`);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        ...ResourceRequest.RESOURCE_DEFAULTS,
        memory: 16384,
      });
      expect(res.body.data.idleTime).toBe(72);
    });

    test('returns an approved idleTime of 0 (never)', async () => {
      await makeRequest({ status: 'approved', resourceType: 'idleTime', value: 0, reviewedAt: new Date() });
      const res = await as(aliceKey).get(`/effective/${site.id}/web/alice`);
      expect(res.body.data.idleTime).toBe(0);
    });

    test('403 when a non-admin asks about another user', async () => {
      const res = await as(bobKey).get(`/effective/${site.id}/web/alice`);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    });

    test('admins may query any user', async () => {
      const res = await as(adminKey).get(`/effective/${site.id}/web/alice`);
      expect(res.status).toBe(200);
    });
  });

  describe('POST /', () => {
    const valid = () => ({ siteId: site.id, hostname: 'web', resourceType: 'memory', value: 4096 });

    test.each([
      ['siteId', { siteId: undefined }],
      ['hostname', { hostname: '   ' }],
      ['resourceType', { resourceType: undefined }],
      ['resourceType', { resourceType: 'gpus' }],
      ['value', { value: undefined }],
      ['value', { value: -1 }],
      ['value', { value: 'abc' }],
    ])('400 invalid_request for a bad %s', async (_field, override) => {
      const res = await as(aliceKey).post('/', { ...valid(), ...override });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_request');
    });

    test('404 for an unknown site', async () => {
      const res = await as(aliceKey).post('/', { ...valid(), siteId: 999999 });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('site_not_found');
    });

    test('auto-approves values at or below the default as "system"', async () => {
      const res = await as(aliceKey).post('/', { ...valid(), hostname: '  WEB ', comment: 'pls' });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        siteId: site.id,
        hostname: 'web',
        username: 'alice',
        resourceType: 'memory',
        value: 4096,
        status: 'approved',
        comment: 'pls',
        reviewedBy: 'system',
      });
      expect(res.body.data.reviewedAt).toEqual(expect.any(String));
    });

    test('leaves values above the default pending', async () => {
      const res = await as(aliceKey).post('/', { ...valid(), value: 65536 });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ status: 'pending', reviewedBy: null, reviewedAt: null });
    });

    test('admins are always auto-approved as themselves', async () => {
      const res = await as(adminKey).post('/', { ...valid(), value: 65536 });
      expect(res.body.data).toMatchObject({ status: 'approved', reviewedBy: 'admin', username: 'admin' });
    });

    test('accepts numeric strings', async () => {
      const res = await as(aliceKey).post('/', { ...valid(), siteId: String(site.id), value: '2048' });
      expect(res.status).toBe(201);
      expect(res.body.data.value).toBe(2048);
    });

    test('auto-approval enqueues a reconfigure job per provisioned container only', async () => {
      const provisioned = await makeContainer({ containerId: '101' });
      await makeContainer({ hostname: 'web2' });
      await as(aliceKey).post('/', valid());
      const jobs = await reconfigureJobs();
      expect(jobs.map((j) => j.command)).toEqual([
        `node bin/reconfigure-container.js --container-id=${provisioned.id}`,
      ]);
    });

    test('pending requests enqueue nothing', async () => {
      await makeContainer({ containerId: '101' });
      await as(aliceKey).post('/', { ...valid(), value: 65536 });
      expect(await reconfigureJobs()).toHaveLength(0);
    });

    describe('idleTime', () => {
      const idle = (value) => ({ ...valid(), resourceType: 'idleTime', value });

      test.each([1, 24, 72])('auto-approves a shorter-or-equal %i hours', async (value) => {
        const res = await as(aliceKey).post('/', idle(value));
        expect(res.status).toBe(201);
        expect(res.body.data).toMatchObject({ resourceType: 'idleTime', value, status: 'approved' });
      });

      test.each([73, 720, 0])('leaves a longer or "never" (%i) pending', async (value) => {
        const res = await as(aliceKey).post('/', idle(value));
        expect(res.status).toBe(201);
        expect(res.body.data.status).toBe('pending');
      });

      test('auto-approval does not enqueue a reconfigure job', async () => {
        await makeContainer({ containerId: '101' });
        await as(aliceKey).post('/', idle(8));
        expect(await reconfigureJobs()).toHaveLength(0);
      });
    });
  });

  describe('PUT /:id/approve', () => {
    test('403 for non-admins', async () => {
      const pending = await makeRequest({});
      const res = await as(aliceKey).put(`/${pending.id}/approve`, {});
      expect(res.status).toBe(403);
    });

    test('404 for an unknown request', async () => {
      const res = await as(adminKey).put('/999999/approve', {});
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    });

    test('409 when already reviewed', async () => {
      const done = await makeRequest({ status: 'approved' });
      const res = await as(adminKey).put(`/${done.id}/approve`, {});
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('already_reviewed');
    });

    test('422 without a provisioned container', async () => {
      await makeContainer({});
      const pending = await makeRequest({});
      const res = await as(adminKey).put(`/${pending.id}/approve`, {});
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('container_not_found');
      expect((await pending.reload()).status).toBe('pending');
    });

    test('approves and enqueues a reconfigure job', async () => {
      const container = await makeContainer({ containerId: '101' });
      const pending = await makeRequest({});
      const res = await as(adminKey).put(`/${pending.id}/approve`, { adminComment: 'ok' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        id: pending.id,
        status: 'approved',
        reviewedBy: 'admin',
        adminComment: 'ok',
      });
      const jobs = await reconfigureJobs();
      expect(jobs.map((j) => j.command)).toEqual([
        `node bin/reconfigure-container.js --container-id=${container.id}`,
      ]);
    });

    test('approves idleTime without a provisioned container or reconfigure job', async () => {
      await makeContainer({});
      const pending = await makeRequest({ resourceType: 'idleTime', value: 0 });
      const res = await as(adminKey).put(`/${pending.id}/approve`, {});
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('approved');
      expect(await reconfigureJobs()).toHaveLength(0);
    });

    test('approving idleTime for a provisioned container enqueues nothing', async () => {
      await makeContainer({ containerId: '101' });
      const pending = await makeRequest({ resourceType: 'idleTime', value: 168 });
      await as(adminKey).put(`/${pending.id}/approve`, {});
      expect(await reconfigureJobs()).toHaveLength(0);
    });
  });

  describe('PUT /:id/deny', () => {
    test('403 for non-admins', async () => {
      const pending = await makeRequest({});
      const res = await as(aliceKey).put(`/${pending.id}/deny`, {});
      expect(res.status).toBe(403);
    });

    test('404 for an unknown request', async () => {
      const res = await as(adminKey).put('/999999/deny', {});
      expect(res.status).toBe(404);
    });

    test('409 when already reviewed', async () => {
      const done = await makeRequest({ status: 'denied' });
      const res = await as(adminKey).put(`/${done.id}/deny`, {});
      expect(res.status).toBe(409);
    });

    test('denies with an admin comment and enqueues nothing', async () => {
      await makeContainer({ containerId: '101' });
      const pending = await makeRequest({});
      const res = await as(adminKey).put(`/${pending.id}/deny`, { adminComment: 'no' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'denied', reviewedBy: 'admin', adminComment: 'no' });
      expect(await reconfigureJobs()).toHaveLength(0);
    });
  });
});
