/**
 * Email account requests end to end through the API: the send-limit baseline
 * on create, owners tightening directly but loosening (raising a limit,
 * turning unsubscribe headers off) only through requests, and admin approval
 * on the Resource Requests endpoints applying the change.
 */

const request = require('supertest');
const { buildApp, bearer } = require('../../../tests/helpers/app');
const { resetDb, closeDb, createUser, createApiKey } = require('../../../tests/helpers/db');
const { ExternalDomain, MailAccount, ResourceRequest } = require('../../../models');

describe('mail account requests', () => {
  let app;
  let adminKey;
  let aliceKey;
  let bobKey;
  let domain;

  beforeAll(async () => {
    // Order matters: resetDb() first (see tests/helpers/app.js).
    await resetDb();
    app = buildApp();
    const admin = await createUser({ uid: 'limitadmin' }); // first user is auto-promoted
    adminKey = (await createApiKey(admin)).plainKey;
    aliceKey = (await createApiKey(await createUser({ uid: 'alice' }))).plainKey;
    bobKey = (await createApiKey(await createUser({ uid: 'bob' }))).plainKey;
    domain = await ExternalDomain.create({
      name: 'example.com', mailEnabled: true, mailDnsVerified: true, mailMxVerified: true,
    });
  });

  afterAll(closeDb);

  const as = (key) => ({
    get: (url) => request(app).get(url).set(...bearer(key)),
    post: (url, body) => request(app).post(url).set(...bearer(key)).send(body),
    put: (url, body) => request(app).put(url).set(...bearer(key)).send(body),
    patch: (url, body) => request(app).patch(url).set(...bearer(key)).send(body),
  });

  const createAccount = async (key, localPart) => {
    const res = await as(key).post('/api/v1/mail-accounts', { externalDomainId: domain.id, localPart });
    expect(res.status).toBe(201);
    return res.body.data;
  };

  test('every account starts at 10/hour and 100/day, admin-created ones too', async () => {
    const mine = await createAccount(aliceKey, 'alice-app');
    expect(mine).toMatchObject({ sendLimitHourly: 10, sendLimitDaily: 100 });
    const admins = await createAccount(adminKey, 'ops');
    expect(admins).toMatchObject({ sendLimitHourly: 10, sendLimitDaily: 100 });
  });

  test('owners tighten or return to the default directly; admin edits are recorded as approved requests', async () => {
    const account = await createAccount(aliceKey, 'alice-direct');
    const url = `/api/v1/mail-accounts/${account.id}`;
    const raise = await as(aliceKey).patch(url, { sendLimitDaily: 1000 });
    expect(raise.status).toBe(403);
    expect(raise.body.error.code).toBe('approval_required');
    expect((await as(aliceKey).patch(url, { sendLimitDaily: 50 })).body.data.sendLimitDaily).toBe(50);
    expect((await as(aliceKey).patch(url, { sendLimitDaily: 100 })).body.data.sendLimitDaily).toBe(100);

    const res = await as(adminKey).patch(url, { sendLimitHourly: 50, sendLimitDaily: null });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ sendLimitHourly: 50, sendLimitDaily: null });

    const all = await as(adminKey).get('/api/v1/resource-requests?status=approved');
    const recorded = all.body.data.filter((r) => r.mailAccountId === account.id);
    expect(recorded).toEqual(expect.arrayContaining([
      expect.objectContaining({ resourceType: 'mail_hourly', value: 50, reviewedBy: 'limitadmin' }),
      expect.objectContaining({ resourceType: 'mail_daily', value: 0, reviewedBy: 'limitadmin' }),
      expect.objectContaining({ resourceType: 'mail_daily', value: 50, reviewedBy: 'system' }),
    ]));
  });

  test('an owner can request unlimited; approval clears the limit', async () => {
    const account = await createAccount(aliceKey, 'alice-unlimited');
    const filed = await as(aliceKey).post(`/api/v1/mail-accounts/${account.id}/requests`, { sendLimitDaily: null });
    expect(filed.status).toBe(201);
    expect(filed.body.data[0]).toMatchObject({ resourceType: 'mail_daily', value: 0, status: 'pending' });
    await as(adminKey).put(`/api/v1/resource-requests/${filed.body.data[0].id}/approve`, {});
    expect((await MailAccount.findByPk(account.id)).sendLimitDaily).toBeNull();
  });

  test('turning unsubscribe headers off needs approval; turning them on does not', async () => {
    const account = await createAccount(aliceKey, 'alice-receipts');
    const url = `/api/v1/mail-accounts/${account.id}`;
    const direct = await as(aliceKey).patch(url, { unsubscribeHeaders: false });
    expect(direct.status).toBe(403);
    expect(direct.body.error.code).toBe('approval_required');

    const filed = await as(aliceKey).post(`${url}/requests`, { unsubscribeHeaders: false, comment: 'order receipts' });
    expect(filed.status).toBe(201);
    expect(filed.body.data[0]).toMatchObject({ resourceType: 'mail_unsubscribe', value: 0, status: 'pending' });
    expect((await MailAccount.findByPk(account.id)).unsubscribeHeaders).toBe(true);

    const approved = await as(adminKey).put(`/api/v1/resource-requests/${filed.body.data[0].id}/approve`, {});
    expect(approved.status).toBe(200);
    expect((await MailAccount.findByPk(account.id)).unsubscribeHeaders).toBe(false);

    const on = await as(aliceKey).patch(url, { unsubscribeHeaders: true });
    expect(on.status).toBe(200);
    expect(on.body.data.unsubscribeHeaders).toBe(true);
  });

  test('a raise is pending until an admin approves it on the resource-requests endpoints', async () => {
    const account = await createAccount(aliceKey, 'alice-news');
    const filed = await as(aliceKey).post(`/api/v1/mail-accounts/${account.id}/requests`, {
      sendLimitDaily: 500, comment: 'weekly newsletter',
    });
    expect(filed.status).toBe(201);
    expect(filed.body.data).toEqual([expect.objectContaining({
      mailAccountId: account.id, username: 'alice', resourceType: 'mail_daily', value: 500, status: 'pending',
    })]);
    const requestId = filed.body.data[0].id;

    // Alice sees it under My Requests with the address, and nothing sensitive.
    const mine = await as(aliceKey).get('/api/v1/resource-requests?status=pending');
    const row = mine.body.data.find((r) => r.id === requestId);
    expect(row.mailAccount).toEqual({ id: account.id, localPart: 'alice-news', domain: { name: 'example.com' } });
    expect(row.siteId).toBeNull();
    expect(JSON.stringify(mine.body)).not.toMatch(/passwordHash|argon2/);
    expect((await MailAccount.findByPk(account.id)).sendLimitDaily).toBe(100);

    const approved = await as(adminKey).put(`/api/v1/resource-requests/${requestId}/approve`, { adminComment: 'ok' });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({ status: 'approved', reviewedBy: 'limitadmin', adminComment: 'ok' });
    expect((await MailAccount.findByPk(account.id)).sendLimitDaily).toBe(500);
  });

  test('lowering a limit applies immediately', async () => {
    const account = await createAccount(aliceKey, 'alice-quiet');
    const res = await as(aliceKey).post(`/api/v1/mail-accounts/${account.id}/requests`, { sendLimitHourly: 2 });
    expect(res.body.data[0]).toMatchObject({ status: 'approved', reviewedBy: 'system' });
    expect((await MailAccount.findByPk(account.id)).sendLimitHourly).toBe(2);
  });

  test('denying leaves the limit alone', async () => {
    const account = await createAccount(aliceKey, 'alice-denied');
    const filed = await as(aliceKey).post(`/api/v1/mail-accounts/${account.id}/requests`, { sendLimitHourly: 1000 });
    const denied = await as(adminKey).put(`/api/v1/resource-requests/${filed.body.data[0].id}/deny`, {});
    expect(denied.body.data.status).toBe('denied');
    expect((await MailAccount.findByPk(account.id)).sendLimitHourly).toBe(10);
  });

  test('approving after the account was deleted is a 422 and the request stays pending', async () => {
    const account = await createAccount(aliceKey, 'alice-gone');
    const filed = await as(aliceKey).post(`/api/v1/mail-accounts/${account.id}/requests`, { sendLimitDaily: 300 });
    expect((await request(app).delete(`/api/v1/mail-accounts/${account.id}`).set(...bearer(aliceKey))).status).toBe(204);

    const res = await as(adminKey).put(`/api/v1/resource-requests/${filed.body.data[0].id}/approve`, {});
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('mail_account_not_found');
    const pending = await as(adminKey).get('/api/v1/resource-requests?status=pending');
    expect(pending.body.data.find((r) => r.id === filed.body.data[0].id).mailAccount.localPart).toBe('alice-gone');
  });

  test('other users cannot request limits for an account they do not own', async () => {
    const account = await createAccount(aliceKey, 'alice-private');
    const res = await as(bobKey).post(`/api/v1/mail-accounts/${account.id}/requests`, { sendLimitDaily: 500 });
    expect(res.status).toBe(404);
  });

  test('a request needs at least one requestable field', async () => {
    const account = await createAccount(aliceKey, 'alice-invalid');
    const url = `/api/v1/mail-accounts/${account.id}/requests`;
    const empty = await as(aliceKey).post(url, { comment: 'more please' });
    expect(empty.status).toBe(400);
    expect(empty.body.error.code).toBe('invalid_request');
    expect((await as(aliceKey).post(url, { sendLimitDaily: 0 })).status).toBe(400);
    // JSON values only: no coercion of strings or booleans.
    expect((await as(aliceKey).post(url, { sendLimitDaily: '25' })).status).toBe(400);
    expect((await as(aliceKey).post(url, { sendLimitDaily: true })).status).toBe(400);
  });

  test('the model requires exactly one target matched to the request type', async () => {
    const base = { username: 'alice', value: 1 };
    const account = await createAccount(aliceKey, 'alice-target');
    const invalid = [
      { resourceType: 'mail_hourly', siteId: 1, hostname: 'box' },
      { resourceType: 'mail_hourly', mailAccountId: account.id, siteId: 1, hostname: 'box' },
      { resourceType: 'memory', mailAccountId: account.id },
      { resourceType: 'memory', siteId: 1 },
    ];
    for (const fields of invalid) {
      await expect(ResourceRequest.build({ ...base, ...fields }).validate()).rejects.toThrow(/exactly|need/);
    }
    await expect(ResourceRequest.build({ ...base, resourceType: 'mail_hourly', mailAccountId: account.id }).validate())
      .resolves.toBeTruthy();
    await expect(ResourceRequest.build({ ...base, resourceType: 'memory', siteId: 1, hostname: 'box' }).validate())
      .resolves.toBeTruthy();
  });

  test('the legacy container request endpoint still rejects mail resource types', async () => {
    const res = await as(aliceKey).post('/api/v1/resource-requests', {
      siteId: 1, hostname: 'box', resourceType: 'mail_daily', value: 500,
    });
    expect(res.status).toBe(400);
  });
});
