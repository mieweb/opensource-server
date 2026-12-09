/**
 * mail_hostname must be a DNS name: the agent writes it into the
 * shell-sourced /etc/default/postsrsd and line-based Postfix configs.
 */

const request = require('supertest');
const { buildApp, bearer } = require('../../../../tests/helpers/app');
const { resetDb, closeDb, createUser, createApiKey } = require('../../../../tests/helpers/db');
const { Setting } = require('../../../../models');

describe('mail hostname setting', () => {
  let app;
  let adminKey;

  beforeAll(async () => {
    // Order matters: resetDb() first (see tests/helpers/app.js).
    await resetDb();
    app = buildApp();
    const admin = await createUser({ uid: 'mailadmin' }); // first user is auto-promoted
    adminKey = (await createApiKey(admin, 'admin key')).plainKey;
  });

  afterAll(closeDb);

  const put = (body) => request(app).put('/api/v1/settings').set(...bearer(adminKey)).send(body);

  test('stores a trimmed DNS hostname', async () => {
    expect((await put({ mailHostname: ' mail.example.com ' })).status).toBe(200);
    expect(await Setting.get('mail_hostname')).toBe('mail.example.com');
  });

  test('an empty value clears it', async () => {
    expect((await put({ mailHostname: '' })).status).toBe(200);
    expect(await Setting.get('mail_hostname')).toBe('');
  });

  test.each([
    'mail.example.com$(touch /tmp/pwned)',
    'mail.example.com`id`',
    'mail.example.com\nmydestination = everything',
    'mail example.com',
    '-mail.example.com',
  ])('rejects %p with 422 and leaves the stored value alone', async (bad) => {
    await Setting.set('mail_hostname', 'mail.example.com');
    const res = await put({ mailHostname: bad });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'validation_failed', fields: { mailHostname: 'Must be a DNS hostname' } });
    expect(await Setting.get('mail_hostname')).toBe('mail.example.com');
  });
});
