const request = require('supertest');
const { buildApp, bearer } = require('../../../../tests/helpers/app');
const { resetDb, closeDb, createUser, createApiKey } = require('../../../../tests/helpers/db');
const { Site, Node, Container, ExternalDomain, HTTPService } = require('../../../../models');

describe('HTTP service authentication exceptions', () => {
  let app, owner, site, domain;
  beforeAll(async () => {
    await resetDb();
    app = buildApp();
    await createUser(); // The first user becomes an admin. Exercise the regular owner path.
    const { plainKey } = await createApiKey(await createUser());
    owner = request.agent(app);
    await owner.get('/api/v1/session').set(...bearer(plainKey)).expect(200);
    site = await Site.create({ name: 's', internalDomain: 'ex.test' });
    await Node.create({ siteId: site.id, name: 'n', nodeType: 'dummy' });
    domain = await ExternalDomain.create({
      name: 'apps.example.test', siteId: site.id, authServer: 'http://127.0.0.1:4180',
    });
  });
  afterAll(closeDb);

  const api = (method, path = '') =>
    owner[method](`/api/v1/sites/${site.id}/containers${path}`);
  const service = (hostname, options) => ({
    type: 'http', internalPort: 3000, externalDomainId: domain.id, externalHostname: hostname,
    authRequired: true, ...options,
  });
  const create = (hostname, options) => api('post').send({
    hostname, template: 'debian', services: { s0: service(hostname, options) },
  });
  const put = (containerId, changes) =>
    api('put', `/${containerId}`).send({ services: { s0: changes } });
  const getService = async (containerId) =>
    (await api('get', `/${containerId}`).expect(200)).body.data.services[0];
  const checkIn = () => request(app).post('/api/v1/agents').send({ siteId: site.id, hostname: 'n' });

  test('create, read, edit and clear paths, with a changed agent ETag for a paths-only edit', async () => {
    const authExceptions = ['/health', '/api/webhooks/*', '/.well-known/*'];
    const { containerId } = (await create('app', { authExceptions }).expect(201)).body.data;
    await Container.update({ ipv4Address: '192.0.2.1' }, { where: { id: containerId } });
    const { id, httpService } = await getService(containerId);
    expect(httpService).toMatchObject({ authRequired: true, authExceptions });
    const before = await checkIn().expect(200);
    expect(before.body.data.nginx.httpServices[0]).toMatchObject({ id, authExceptions });

    await put(containerId, { id }).expect(200);
    await put(containerId, { id, authRequired: true }).expect(200);
    await checkIn().set('If-None-Match', before.headers.etag).expect(304);

    await put(containerId, { id, authExceptions: ['/status'] }).expect(200);
    const after = await checkIn().set('If-None-Match', before.headers.etag).expect(200);
    expect(after.headers.etag).not.toBe(before.headers.etag);
    expect(after.body.data.nginx.httpServices[0]).toMatchObject({ authRequired: true, authExceptions: ['/status'] });

    await put(containerId, { id, authExceptions: [] }).expect(200);
    expect((await getService(containerId)).httpService).toMatchObject({ authRequired: true, authExceptions: [] });
  });

  test('new HTTPS services on PUT support exceptions and disabling auth clears them', async () => {
    const { containerId } = (await api('post').send({ hostname: 'box', template: 'debian' }).expect(201)).body.data;
    await put(containerId, service('secure', { type: 'https', authExceptions: ['/health'] })).expect(200);
    const { id, httpService } = await getService(containerId);
    expect(httpService).toMatchObject({ backendProtocol: 'https', authExceptions: ['/health'] });
    await put(containerId, { id, authRequired: false }).expect(200);
    await put(containerId, { id, authRequired: true }).expect(200);
    expect((await getService(containerId)).httpService).toMatchObject({ authRequired: true, authExceptions: [] });
  });

  test('invalid settings return the field to correct and roll back the entire request', async () => {
    const bad = await create('invalid', { authExceptions: ['/oauth2/auth'] }).expect(400);
    expect(bad.body.error.fields['services.s0.authExceptions']).toMatch(/reserved/);
    expect(await Container.count({ where: { hostname: 'invalid' } })).toBe(0);
    await create('disabled', { authRequired: false, authExceptions: ['/health'] }).expect(400);
    await create('tcp', { type: 'tcp', authExceptions: ['/health'] }).expect(400);

    const { containerId } = (await create('valid').expect(201)).body.data;
    const { id, httpService } = await getService(containerId);
    expect(httpService.authExceptions).toEqual([]);
    await put(containerId, { id, authExceptions: null }).expect(400);
    await put(containerId, { id, authRequired: false, authExceptions: ['/health'] }).expect(400);
    await put(containerId, service('bad', { authExceptions: ['/*'] })).expect(400);
    expect((await getService(containerId)).httpService).toMatchObject({ authRequired: true, authExceptions: [] });
  });

  test('an edit can only change services belonging to that container', async () => {
    const first = (await create('first').expect(201)).body.data;
    const second = (await create('second').expect(201)).body.data;
    const { id } = await getService(second.containerId);
    await put(first.containerId, { id, authExceptions: ['/secret'] }).expect(400);
    expect((await getService(second.containerId)).httpService.authExceptions).toEqual([]);
  });

  test('validates the complete rule list before rendering literal nginx paths', () => {
    expect(HTTPService.authExceptionsError(['/', '/foo/', '/A_1-~', '/.well-known/*', '/' + 'x'.repeat(255)], true)).toBeNull();
    expect(HTTPService.authExceptionsError(Array.from({ length: 32 }, (_, i) => '/' + i), true)).toBeNull();
    for (const invalid of [
      null, '/health', {}, [1], ['/a', '/a'], Array.from({ length: 33 }, (_, i) => '/' + i),
      ...['', 'health', '/*', '//', '/foo//bar', '/a*', '/a/*/b', '/a/**', '/a/.', '/a/../b',
        '/oauth2', '/oauth2/*', '/_osaas_accounting', '/_osaas_accounting/x', '/p?x', '/p#f',
        '/a%2fb', '/a b', '/a\\b', '/user/$id', '/a;}', '/a\n', '/' + 'x'.repeat(256)].map(path => [path]),
    ]) {
      expect(HTTPService.authExceptionsError(invalid, true)).toEqual(expect.any(String));
    }
  });
});
