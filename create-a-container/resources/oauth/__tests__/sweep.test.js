const { resetDb, closeDb } = require('../../../tests/helpers/db');
const { OAuthPayload } = require('../../../models');
const { sweep } = require('../service/sweep');

const DAY = 24 * 60 * 60 * 1000;

describe('OAuth sweep', () => {
  beforeAll(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await closeDb();
  });

  const row = (model, id, fields = {}) => OAuthPayload.create({ model, id, payload: {}, ...fields });

  test('removes expired records and dead grants only', async () => {
    const now = new Date();
    const future = new Date(now.getTime() + DAY);

    await row('Grant', 'live-grant', { clientId: 'https://app.example.com/c.json', expiresAt: future });
    await row('RefreshToken', 'live-rt', { grantId: 'live-grant', expiresAt: future });
    await row('Grant', 'dead-grant', { clientId: 'https://app.example.com/c.json', expiresAt: future });
    await row('RefreshToken', 'dead-rt', { grantId: 'dead-grant', expiresAt: new Date(now - 1000) });
    await row('Interaction', 'old-interaction', { expiresAt: new Date(now - 1000) });

    const result = await sweep(now);
    expect(result).toEqual({ expired: 2, grants: 1 });
    const left = (await OAuthPayload.findAll()).map((r) => `${r.model}:${r.id}`).sort();
    expect(left).toEqual(['Grant:live-grant', 'RefreshToken:live-rt']);
  });

  test('keeps a grant whose approved authorization code has not been redeemed yet', async () => {
    await OAuthPayload.destroy({ where: {} });
    const future = new Date(Date.now() + 60 * 1000);
    await row('Grant', 'code-grant', { clientId: 'https://app.example.com/c.json', expiresAt: future });
    await row('AuthorizationCode', 'approved', { grantId: 'code-grant', expiresAt: future });

    expect((await sweep()).grants).toBe(0);
    expect(await OAuthPayload.count({ where: { model: 'Grant' } })).toBe(1);
  });

  test('keeps a grant whose approved code has not been redeemed yet', async () => {
    await OAuthPayload.destroy({ where: {} });
    const future = new Date(Date.now() + 60 * 1000);
    await row('Grant', 'device-grant', { clientId: 'https://os.mieweb.org/oauth/mieweb-cli.json', expiresAt: future });
    await row('DeviceCode', 'approved', { grantId: 'device-grant', expiresAt: future });
    await row('Grant', 'code-grant', { clientId: 'used', expiresAt: future });
    await row('AuthorizationCode', 'approved', { grantId: 'code-grant', expiresAt: future });

    expect((await sweep()).grants).toBe(0);
    expect(await OAuthPayload.count({ where: { model: 'Grant' } })).toBe(2);
  });
});
