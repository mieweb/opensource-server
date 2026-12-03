/**
 * idle_shutdown_enabled system setting (#527): off by default, written only
 * when present, and only a literal `true` turns it on.
 */

const request = require('supertest');
const { buildApp, bearer } = require('../../../../tests/helpers/app');
const { resetDb, closeDb, createUser, createApiKey } = require('../../../../tests/helpers/db');
const { Setting } = require('../../../../models');

describe('idle shutdown setting', () => {
  let app;
  let adminKey;

  beforeAll(async () => {
    // Order matters: resetDb() first (see tests/helpers/app.js).
    await resetDb();
    app = buildApp();
    const admin = await createUser({ uid: 'idleadmin' }); // first user is auto-promoted
    adminKey = (await createApiKey(admin, 'admin key')).plainKey;
  });

  afterAll(closeDb);

  const get = () => request(app).get('/api/v1/settings').set(...bearer(adminKey));
  const put = (body) => request(app).put('/api/v1/settings').set(...bearer(adminKey)).send(body);

  test('defaults to off', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.data.idleShutdownEnabled).toBe(false);
    expect(await Setting.isIdleShutdownEnabled()).toBe(false);
  });

  test('turns on with true and survives saves that omit it', async () => {
    expect((await put({ idleShutdownEnabled: true })).status).toBe(200);
    expect((await get()).body.data.idleShutdownEnabled).toBe(true);

    expect((await put({ bannerMessage: 'hi' })).status).toBe(200);
    expect(await Setting.isIdleShutdownEnabled()).toBe(true);
  });

  test.each([false, 'true', 1, null])('%p turns it off', async (value) => {
    await put({ idleShutdownEnabled: true });
    expect((await put({ idleShutdownEnabled: value })).status).toBe(200);
    expect(await Setting.isIdleShutdownEnabled()).toBe(false);
  });
});
