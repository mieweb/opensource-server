/**
 * TCP/UDP external ports are allocated per site (PR #296). Each site has its
 * own proxy and external IP, so a port used on one site must not push other
 * sites' allocations up the range.
 */

const request = require('supertest');
const { buildApp, bearer } = require('../../../../tests/helpers/app');
const { resetDb, closeDb, createUser, createApiKey } = require('../../../../tests/helpers/db');
const { Site, Node, Service, TransportService } = require('../../../../models');

describe('site-scoped transport port allocation', () => {
  let app;
  let key;
  let siteA;
  let siteB;

  beforeAll(async () => {
    await resetDb();
    app = buildApp();
    const admin = await createUser({ uid: 'portadmin', admin: true });
    ({ plainKey: key } = await createApiKey(admin));
    siteA = await Site.create({ name: 'a', internalDomain: 'a.test' });
    siteB = await Site.create({ name: 'b', internalDomain: 'b.test' });
    await Node.create({ siteId: siteA.id, name: 'na', nodeType: 'dummy' });
    await Node.create({ siteId: siteB.id, name: 'nb', nodeType: 'dummy' });
  });

  afterAll(async () => {
    await closeDb();
  });

  const create = (site, hostname, services) =>
    request(app)
      .post(`/api/v1/sites/${site.id}/containers`)
      .set(...bearer(key))
      .send({ hostname, template: 'ghcr.io/mieweb/opensource-server/cloud:latest', services });

  const transportFor = async (containerId) => {
    const services = await Service.findAll({
      where: { containerId, type: 'transport' },
      include: [{ model: TransportService, as: 'transportService' }],
      order: [['id', 'ASC']],
    });
    return services.map((s) => s.transportService);
  };

  test('POST allocates from the bottom of the range independently on each site', async () => {
    const a1 = await create(siteA, 'ssh1', { ssh: { type: 'tcp', internalPort: 22 } });
    expect(a1.status).toBe(201);
    const a2 = await create(siteA, 'ssh2', { ssh: { type: 'tcp', internalPort: 22 } });
    expect(a2.status).toBe(201);
    const b1 = await create(siteB, 'ssh1', { ssh: { type: 'tcp', internalPort: 22 } });
    expect(b1.status).toBe(201);

    const [tA1] = await transportFor(a1.body.data.containerId);
    const [tA2] = await transportFor(a2.body.data.containerId);
    const [tB1] = await transportFor(b1.body.data.containerId);

    expect(tA1).toMatchObject({ siteId: siteA.id, protocol: 'tcp', externalPort: 2000 });
    expect(tA2).toMatchObject({ siteId: siteA.id, protocol: 'tcp', externalPort: 2001 });
    // Site B is unaffected by the two ports already used on site A.
    expect(tB1).toMatchObject({ siteId: siteB.id, protocol: 'tcp', externalPort: 2000 });
  });

  test('PUT adds a transport service using the container\'s site', async () => {
    const b2 = await create(siteB, 'dns1', {});
    expect(b2.status).toBe(201);
    const id = b2.body.data.containerId;

    const put = await request(app)
      .put(`/api/v1/sites/${siteB.id}/containers/${id}`)
      .set(...bearer(key))
      .send({ services: { ssh: { type: 'tcp', internalPort: 22 } } });
    expect(put.status).toBe(200);

    const [t] = await transportFor(id);
    // 2000 is taken on site B by the previous test; site A's 2001 is irrelevant.
    expect(t).toMatchObject({ siteId: siteB.id, protocol: 'tcp', externalPort: 2001 });
  });

  test('protocols are allocated independently', async () => {
    const res = await create(siteA, 'dns2', { dns: { type: 'udp', internalPort: 53 } });
    expect(res.status).toBe(201);
    const [t] = await transportFor(res.body.data.containerId);
    expect(t).toMatchObject({ siteId: siteA.id, protocol: 'udp', externalPort: 2000 });
  });

  test('nextAvailablePortInRange requires a siteId', async () => {
    await expect(TransportService.nextAvailablePortInRange('tcp', 2000, 65535)).rejects.toThrow(TypeError);
    await expect(TransportService.nextAvailablePortInRange('tcp', 2000, 65535, null)).rejects.toThrow(TypeError);
  });

  test('the (siteId, protocol, externalPort) index rejects a duplicate on the same site only', async () => {
    const [existing] = await TransportService.findAll({ where: { siteId: siteA.id, protocol: 'tcp', externalPort: 2000 } });
    expect(existing).toBeTruthy();
    const svc = await Service.create({ containerId: (await Service.findByPk(existing.serviceId)).containerId, type: 'transport', internalPort: 2222 });
    await expect(
      TransportService.create({ serviceId: svc.id, siteId: siteA.id, protocol: 'tcp', externalPort: 2000 }),
    ).rejects.toThrow();
  });
});
