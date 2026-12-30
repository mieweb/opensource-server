/**
 * Unit tests for the mail-accounts service — repository mocked per the MVC
 * manifesto. Covers the #67 guardrails: one-time passwords, Argon2id p=1
 * hashes, reserved local parts, the domain can-send gate, and admin-only
 * quota/transfer/suppression-removal.
 */

jest.mock('../repository');

const repo = require('../repository');
const svc = require('../service');

const user = { uidNumber: 3001, uid: 'alice', status: 'active' };
const admin = { uidNumber: 3000, uid: 'root-admin', status: 'active' };
const sendableDomain = { id: 1, name: 'example.com', mailEnabled: true, mailDnsVerified: true };
const disabledDomain = { id: 2, name: 'off.example', mailEnabled: false, mailDnsVerified: false };

const session = { uid: 'alice', isAdmin: false };
const adminSession = { uid: 'root-admin', isAdmin: true };

function accountRow(overrides = {}) {
  return {
    id: '7d9fb37e-0000-4000-8000-000000000001',
    uidNumber: user.uidNumber,
    localPart: 'app',
    domain: sendableDomain,
    owner: user,
    quotaBytes: 1024 * 1024 * 1024,
    ...overrides,
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  repo.findUserByUid.mockImplementation(async (uid) => {
    if (uid === 'alice') return user;
    if (uid === 'root-admin') return admin;
    return null;
  });
  repo.getSetting.mockResolvedValue(null);
  repo.findDomain.mockResolvedValue(sendableDomain);
  repo.findByAddress.mockResolvedValue(null);
  repo.create.mockImplementation(async (fields) => accountRow(fields));
  repo.restore.mockImplementation(async (account, fields) => ({ ...account, ...fields, deletedAt: null }));
  // Like the real repo: run planLocked against the row and apply its fields.
  repo.update.mockImplementation(async (account, fields, forwards, { planLocked } = {}) => {
    const { appliedFields = {} } = planLocked ? planLocked(account) : {};
    return { ...account, ...fields, ...appliedFields };
  });
});

/** The { requests, appliedFields } planLocked produced for the nth repo.update call. */
const plannedUpdate = (n = 0, locked) => {
  const [account, , , { planLocked }] = repo.update.mock.calls[n];
  return planLocked(locked ?? account);
};

describe('createAccount', () => {
  test('returns the password once and stores only an Argon2id p=1 hash', async () => {
    const { account, password, connection } = await svc.createAccount(session, {
      externalDomainId: 1,
      localPart: 'app',
    });
    expect(password).toHaveLength(43); // 32 bytes base64url
    const stored = repo.create.mock.calls[0][0];
    expect(stored.passwordHash).toMatch(/^\$argon2id\$/);
    expect(stored.passwordHash).toMatch(/p=1[,$]/);
    expect(Object.values(stored)).not.toContain(password);
    // Default quota applies when no setting and no quotaMb given.
    expect(stored.quotaBytes).toBe(1024 * 1024 * 1024);
    expect(account.uidNumber).toBe(user.uidNumber);
    expect(connection.username).toBe('app@example.com');
    expect(connection.smtp.ports).toEqual([587, 465]);
  });

  test('rejects domains that cannot send', async () => {
    repo.findDomain.mockResolvedValue(disabledDomain);
    await expect(svc.createAccount(session, { externalDomainId: 2, localPart: 'app' }))
      .rejects.toMatchObject({ status: 422, code: 'domain_cannot_send' });
  });

  test('reserves role local parts for admins', async () => {
    await expect(svc.createAccount(session, { externalDomainId: 1, localPart: 'postmaster' }))
      .rejects.toMatchObject({ status: 403, code: 'reserved_local_part' });
    await expect(svc.createAccount(adminSession, { externalDomainId: 1, localPart: 'postmaster' }))
      .resolves.toBeTruthy();
  });

  test('rejects duplicate addresses with 409', async () => {
    repo.findByAddress.mockResolvedValue(accountRow());
    await expect(svc.createAccount(session, { externalDomainId: 1, localPart: 'app' }))
      .rejects.toMatchObject({ status: 409, code: 'address_taken' });
  });

  test('recreating a soft-deleted address restores it so suppressions survive', async () => {
    const deleted = accountRow({ deletedAt: new Date(), enabled: false });
    repo.findByAddress.mockResolvedValue(deleted);
    const { account, password } = await svc.createAccount(session, { externalDomainId: 1, localPart: 'app' });
    expect(password).toHaveLength(43);
    expect(repo.create).not.toHaveBeenCalled();
    const [restored, fields] = repo.restore.mock.calls[0];
    expect(restored).toBe(deleted);
    expect(fields).toMatchObject({
      uidNumber: user.uidNumber,
      enabled: true,
      unsubscribeHeaders: true,
      forwardKeepCopy: true,
      lastRotatedAt: null,
    });
    expect(account.id).toBe(deleted.id);
    expect(repo.restore.mock.calls[0][2]).toEqual({ expectedOwnerUidNumber: user.uidNumber });
  });

  test('a restore that lost the race (row changed under the lock) is 409, not a takeover', async () => {
    repo.findByAddress.mockResolvedValue(accountRow({ deletedAt: new Date() }));
    repo.restore.mockResolvedValue(null);
    await expect(svc.createAccount(session, { externalDomainId: 1, localPart: 'app' }))
      .rejects.toMatchObject({ status: 409, code: 'address_taken' });
  });

  test('admins restore without an owner guard', async () => {
    repo.findByAddress.mockResolvedValue(accountRow({ deletedAt: new Date() }));
    await svc.createAccount(adminSession, { externalDomainId: 1, localPart: 'app' });
    expect(repo.restore.mock.calls[0][2]).toEqual({ expectedOwnerUidNumber: undefined });
  });

  test('only admins can set a quota at create', async () => {
    await expect(svc.createAccount(session, { externalDomainId: 1, localPart: 'app', quotaMb: 10 }))
      .rejects.toMatchObject({ status: 403, code: 'admin_required' });
    await svc.createAccount(adminSession, { externalDomainId: 1, localPart: 'app', quotaMb: 10 });
    expect(repo.create.mock.calls[0][0].quotaBytes).toBe(10 * 1024 * 1024);
  });

  test('every account starts at the 10/100 send-limit baseline, admin-created ones too', async () => {
    await svc.createAccount(session, { externalDomainId: 1, localPart: 'app' });
    expect(repo.create.mock.calls[0][0]).toMatchObject({ sendLimitHourly: 10, sendLimitDaily: 100 });
    await svc.createAccount(adminSession, { externalDomainId: 1, localPart: 'other' });
    expect(repo.create.mock.calls[1][0]).toMatchObject({ sendLimitHourly: 10, sendLimitDaily: 100 });
  });

  test('a non-admin recreating a deleted address gets the baseline back', async () => {
    repo.findByAddress.mockResolvedValue(accountRow({ deletedAt: new Date(), sendLimitDaily: 5000 }));
    await svc.createAccount(session, { externalDomainId: 1, localPart: 'app' });
    expect(repo.restore.mock.calls[0][1]).toMatchObject({ sendLimitHourly: 10, sendLimitDaily: 100 });
  });
});

describe('account requests', () => {
  // Runs the service's plan against the given (locked) row, like the repo does.
  let applied;
  beforeEach(() => {
    applied = [];
    repo.createAccountRequests.mockImplementation(async (account, plan) => {
      const { requests, appliedFields } = plan(account);
      applied.push(appliedFields);
      return requests;
    });
  });

  test('owners may tighten requestable fields directly but loosening needs approval', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitHourly: 10, sendLimitDaily: 100, unsubscribeHeaders: false }));
    await svc.updateAccount(session, 'x-id', { sendLimitDaily: 50, unsubscribeHeaders: true });
    expect(repo.update.mock.calls[0][1]).toEqual({ unsubscribeHeaders: true });
    expect(plannedUpdate(0)).toEqual({
      appliedFields: { sendLimitDaily: 50 },
      requests: [expect.objectContaining({ resourceType: 'mail_daily', value: 50, status: 'approved', reviewedBy: 'system' })],
    });

    repo.findById.mockResolvedValue(accountRow({ sendLimitHourly: 10, sendLimitDaily: 100, unsubscribeHeaders: true }));
    for (const body of [{ sendLimitDaily: 500 }, { sendLimitHourly: null }, { unsubscribeHeaders: false }]) {
      await expect(svc.updateAccount(session, 'x-id', body))
        .rejects.toMatchObject({ status: 403, code: 'approval_required' });
    }
  });

  test('admin PATCH of limits is recorded as auto-approved requests; null (unlimited) is stored as 0', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitHourly: 10, sendLimitDaily: 100, unsubscribeHeaders: true }));
    const updated = await svc.updateAccount(adminSession, 'x-id', {
      sendLimitHourly: null, sendLimitDaily: 500, unsubscribeHeaders: false,
    });
    expect(repo.update.mock.calls[0][1]).toEqual({ unsubscribeHeaders: false });
    expect(updated).toMatchObject({ sendLimitHourly: null, sendLimitDaily: 500 });
    expect(plannedUpdate(0).requests).toEqual([
      expect.objectContaining({ resourceType: 'mail_hourly', value: 0, status: 'approved', reviewedBy: 'root-admin' }),
      expect.objectContaining({ resourceType: 'mail_daily', value: 500, status: 'approved', reviewedBy: 'root-admin' }),
    ]);
  });

  test('a PATCH that leaves a limit unchanged files no request', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitHourly: 10, sendLimitDaily: 100 }));
    await svc.updateAccount(adminSession, 'x-id', { sendLimitHourly: 10, sendLimitDaily: 100 });
    expect(plannedUpdate(0)).toEqual({ requests: [], appliedFields: {} });
  });

  test('owners may raise a limit up to the default themselves; above it needs approval', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitHourly: 5, sendLimitDaily: 300 }));
    const rows = await svc.requestChanges(session, 'x-id', { sendLimitHourly: 10, sendLimitDaily: 200 });
    expect(rows.map((r) => r.status)).toEqual(['approved', 'approved']);
    expect(applied[0]).toEqual({ sendLimitHourly: 10, sendLimitDaily: 200 });

    await svc.updateAccount(session, 'x-id', { sendLimitHourly: 10 });
    expect(plannedUpdate(0).appliedFields).toEqual({ sendLimitHourly: 10 });
    await expect(svc.updateAccount(session, 'x-id', { sendLimitHourly: 11 }))
      .rejects.toMatchObject({ status: 403, code: 'approval_required' });
  });

  test('an owner can request unlimited; it is pending and stored as 0', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitHourly: 10, sendLimitDaily: 100 }));
    const [row] = await svc.requestChanges(session, 'x-id', { sendLimitDaily: null });
    expect(row).toMatchObject({ resourceType: 'mail_daily', value: 0, status: 'pending' });
    expect(applied[0]).toEqual({});
  });

  test('a non-admin raise is filed pending and nothing is applied', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitHourly: 10, sendLimitDaily: 100 }));
    const rows = await svc.requestChanges(session, 'x-id', { sendLimitDaily: 500, comment: 'newsletter' });
    expect(rows).toEqual([expect.objectContaining({
      username: 'alice', resourceType: 'mail_daily', value: 500, comment: 'newsletter',
      status: 'pending', reviewedBy: null, reviewedAt: null,
    })]);
    expect(applied[0]).toEqual({});
  });

  test('tightening is auto-approved and applied with the request rows', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitHourly: 10, sendLimitDaily: 100 }));
    const rows = await svc.requestChanges(session, 'x-id', { sendLimitHourly: 5, sendLimitDaily: 200 });
    expect(rows.map((r) => [r.resourceType, r.status, r.reviewedBy])).toEqual([
      ['mail_hourly', 'approved', 'system'],
      ['mail_daily', 'pending', null],
    ]);
    expect(applied[0]).toEqual({ sendLimitHourly: 5 });
  });

  test('adding a limit to an unlimited account is tightening', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitHourly: null, sendLimitDaily: null }));
    const [row] = await svc.requestChanges(session, 'x-id', { sendLimitHourly: 50 });
    expect(row.status).toBe('approved');
  });

  test('turning unsubscribe headers off is a pending request stored as 0', async () => {
    repo.findById.mockResolvedValue(accountRow({ unsubscribeHeaders: true }));
    const [row] = await svc.requestChanges(session, 'x-id', { unsubscribeHeaders: false, comment: 'receipts' });
    expect(row).toMatchObject({ resourceType: 'mail_unsubscribe', value: 0, status: 'pending' });
    expect(applied[0]).toEqual({});
  });

  test('admin requests are approved and applied immediately', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitHourly: 10, sendLimitDaily: 100 }));
    const [row] = await svc.requestChanges(adminSession, 'x-id', { sendLimitDaily: 10000 });
    expect(row).toMatchObject({ status: 'approved', reviewedBy: 'root-admin', username: 'root-admin' });
    expect(applied[0]).toEqual({ sendLimitDaily: 10000 });
  });

  test('requests for someone else\'s account are 404 (existence hidden)', async () => {
    repo.findById.mockResolvedValue(accountRow({ uidNumber: 9999 }));
    await expect(svc.requestChanges(session, 'x-id', { sendLimitDaily: 500 }))
      .rejects.toMatchObject({ status: 404 });
    expect(repo.createAccountRequests).not.toHaveBeenCalled();
  });

  test('auto-approval is decided from the locked row, not the earlier snapshot', async () => {
    // Snapshot says 1000/day, but an admin lowered it to 100 before the lock.
    repo.findById.mockResolvedValue(accountRow({ sendLimitDaily: 1000 }));
    repo.createAccountRequests.mockImplementationOnce(async (account, plan) => {
      const { requests, appliedFields } = plan({ ...account, sendLimitDaily: 100 });
      applied.push(appliedFields);
      return requests;
    });
    const [row] = await svc.requestChanges(session, 'x-id', { sendLimitDaily: 500 });
    expect(row.status).toBe('pending');
    expect(applied[0]).toEqual({});
    expect(repo.createAccountRequests.mock.calls[0][2]).toEqual({ expectedOwnerUidNumber: user.uidNumber });
  });

  test('requests are 404 when ownership changed before the lock', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitDaily: 100 }));
    repo.createAccountRequests.mockResolvedValueOnce(null);
    await expect(svc.requestChanges(session, 'x-id', { sendLimitDaily: 50 }))
      .rejects.toMatchObject({ status: 404 });
  });

  test('owner PATCH re-checks loosening against the locked row', async () => {
    repo.findById.mockResolvedValue(accountRow({ sendLimitDaily: 1000 }));
    repo.update.mockImplementationOnce(async (account, fields, forwards, { planLocked }) => {
      planLocked({ ...account, sendLimitDaily: 100 });
      return { ...account, ...fields };
    });
    await expect(svc.updateAccount(session, 'x-id', { sendLimitDaily: 500 }))
      .rejects.toMatchObject({ status: 403, code: 'approval_required' });
  });

  test('approveAccountRequest applies and approves in one repo call, mapping errors', async () => {
    const review = { reviewedBy: 'root-admin', reviewedAt: new Date(), adminComment: null };
    repo.approveAccountRequest.mockResolvedValue({ request: { id: 7, status: 'approved' } });
    await expect(svc.approveAccountRequest({ id: 7, resourceType: 'mail_unsubscribe', value: 0 }, review))
      .resolves.toEqual({ id: 7, status: 'approved' });
    const [id, field, fromValue, passedReview] = repo.approveAccountRequest.mock.calls[0];
    expect([id, field, fromValue(0), passedReview]).toEqual([7, 'unsubscribeHeaders', false, review]);
    await svc.approveAccountRequest({ id: 8, resourceType: 'mail_daily', value: 0 }, review);
    const limitFromValue = repo.approveAccountRequest.mock.calls[1][2];
    expect([limitFromValue(0), limitFromValue(500)]).toEqual([null, 500]);

    repo.approveAccountRequest.mockResolvedValue({ error: 'already_reviewed' });
    await expect(svc.approveAccountRequest({ id: 7, resourceType: 'mail_daily', value: 500 }, review))
      .rejects.toMatchObject({ status: 409, code: 'already_reviewed' });
    repo.approveAccountRequest.mockResolvedValue({ error: 'mail_account_not_found' });
    await expect(svc.approveAccountRequest({ id: 7, resourceType: 'mail_daily', value: 500 }, review))
      .rejects.toMatchObject({ status: 422, code: 'mail_account_not_found' });
    await expect(svc.approveAccountRequest({ id: 7, resourceType: 'memory', value: 1 }, review))
      .rejects.toMatchObject({ status: 422 });
  });
});
describe('updateAccount', () => {
  test('owner can toggle enabled and turn unsubscribe headers on, but not quota or transfer', async () => {
    repo.findById.mockResolvedValue(accountRow({ unsubscribeHeaders: false }));
    await svc.updateAccount(session, 'x-id', { enabled: false, unsubscribeHeaders: true });
    expect(repo.update.mock.calls[0][1]).toEqual({ enabled: false, unsubscribeHeaders: true });
    expect(repo.update.mock.calls[0][3]).toEqual({ expectedOwnerUidNumber: user.uidNumber, planLocked: expect.any(Function) });

    await expect(svc.updateAccount(session, 'x-id', { quotaMb: 5 }))
      .rejects.toMatchObject({ status: 403, code: 'admin_required' });
    await expect(svc.updateAccount(session, 'x-id', { username: 'bob' }))
      .rejects.toMatchObject({ status: 403, code: 'admin_required' });
  });

  test('admin transfer resolves the target user and rejects inactive users', async () => {
    repo.findById.mockResolvedValue(accountRow());
    repo.findUserByUid.mockImplementation(async (uid) => {
      if (uid === 'root-admin') return admin;
      if (uid === 'bob') return { uidNumber: 3002, uid: 'bob', status: 'active' };
      if (uid === 'carol') return { uidNumber: 3003, uid: 'carol', status: 'disabled' };
      return null;
    });
    await svc.updateAccount(adminSession, 'x-id', { username: 'bob' });
    expect(repo.update.mock.calls[0][1]).toEqual({ uidNumber: 3002 });
    // The previous owner's forwards are cleared on transfer.
    expect(repo.update.mock.calls[0][2]).toEqual([]);
    expect(repo.update.mock.calls[0][3]).toEqual({ expectedOwnerUidNumber: undefined, planLocked: expect.any(Function) });

    await expect(svc.updateAccount(adminSession, 'x-id', { username: 'carol' }))
      .rejects.toMatchObject({ status: 422, code: 'user_inactive' });
    await expect(svc.updateAccount(adminSession, 'x-id', { username: 'nobody' }))
      .rejects.toMatchObject({ status: 404, code: 'user_not_found' });
  });

  test('non-owner non-admin gets a 404 (existence hidden)', async () => {
    repo.findById.mockResolvedValue(accountRow({ uidNumber: 9999 }));
    await expect(svc.updateAccount(session, 'x-id', { enabled: false }))
      .rejects.toMatchObject({ status: 404 });
  });

  test('owner can set forwards (deduped) and keep-copy; omitted forwards are untouched', async () => {
    repo.findById.mockResolvedValue(accountRow());
    await svc.updateAccount(session, 'x-id', {
      forwards: ['a@gmail.com', 'b@other.org', 'a@gmail.com'],
      forwardKeepCopy: false,
    });
    expect(repo.update.mock.calls[0][1]).toEqual({ forwardKeepCopy: false });
    expect(repo.update.mock.calls[0][2]).toEqual(['a@gmail.com', 'b@other.org']);

    await svc.updateAccount(session, 'x-id', { description: 'x' });
    expect(repo.update.mock.calls[1][2]).toBeUndefined();
  });

  test('owner receives not found if ownership changes before the update commits', async () => {
    repo.findById.mockResolvedValue(accountRow());
    repo.update.mockResolvedValue(null);

    await expect(svc.updateAccount(session, 'x-id', { forwards: ['new@example.net'] }))
      .rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(repo.update).toHaveBeenCalledWith(
      expect.any(Object),
      {},
      ['new@example.net'],
      { expectedOwnerUidNumber: user.uidNumber, planLocked: expect.any(Function) },
    );
  });

  test('forwarding to the account itself is rejected', async () => {
    repo.findById.mockResolvedValue(accountRow());
    await expect(svc.updateAccount(session, 'x-id', { forwards: ['app@example.com'] }))
      .rejects.toMatchObject({ status: 422, code: 'forward_to_self' });
  });
});

describe('updateMailAccount validator', () => {
  const { updateMailAccount } = require('../validator');

  test('lowercases forwards and caps them at 5', () => {
    expect(updateMailAccount.parse({ forwards: [' A@Gmail.com '] }).forwards).toEqual(['a@gmail.com']);
    expect(updateMailAccount.safeParse({ forwards: ['not-an-address'] }).success).toBe(false);
    const six = Array.from({ length: 6 }, (_, i) => `u${i}@x.org`);
    expect(updateMailAccount.safeParse({ forwards: six }).success).toBe(false);
  });
});

describe('rotatePassword', () => {
  test('returns a fresh password and stores a new hash + lastRotatedAt', async () => {
    repo.findById.mockResolvedValue(accountRow());
    const { password } = await svc.rotatePassword(session, 'x-id');
    expect(password).toHaveLength(43);
    const fields = repo.update.mock.calls[0][1];
    expect(fields.passwordHash).toMatch(/^\$argon2id\$/);
    expect(fields.lastRotatedAt).toBeInstanceOf(Date);
  });
});

describe('suppressions', () => {
  test('owner can list but only admins can remove', async () => {
    repo.findById.mockResolvedValue(accountRow());
    repo.findSuppressions.mockResolvedValue([]);
    await expect(svc.listSuppressions(session, 'x-id')).resolves.toEqual([]);

    await expect(svc.removeSuppression(session, 'x-id', 1))
      .rejects.toMatchObject({ status: 403, code: 'admin_required' });

    repo.findSuppression.mockResolvedValue({ id: 1 });
    repo.destroySuppression.mockResolvedValue();
    await svc.removeSuppression(adminSession, 'x-id', 1);
    expect(repo.destroySuppression).toHaveBeenCalled();
  });
});
