jest.mock('../../../models', () => ({
  MailAccount: {
    sequelize: { transaction: jest.fn() },
    findByPk: jest.fn(),
  },
  MailForward: {
    destroy: jest.fn(),
    bulkCreate: jest.fn(),
  },
  ResourceRequest: {
    findByPk: jest.fn(),
    create: jest.fn(),
  },
}));

const { MailAccount, MailForward, ResourceRequest } = require('../../../models');
const repo = require('../repository');

const transaction = { LOCK: { UPDATE: 'UPDATE' } };

beforeEach(() => {
  jest.resetAllMocks();
  MailAccount.sequelize.transaction.mockImplementation((work) => work(transaction));
});

describe('update', () => {
  test('locks and reloads the account before checking ownership', async () => {
    const staleAccount = { id: 'account-id', uidNumber: 1 };
    const currentAccount = { id: staleAccount.id, uidNumber: 2, update: jest.fn() };
    MailAccount.findByPk.mockResolvedValueOnce(currentAccount);

    await expect(repo.update(
      staleAccount,
      {},
      ['destination@example.net'],
      { expectedOwnerUidNumber: 1 },
    )).resolves.toBeNull();

    expect(MailAccount.findByPk).toHaveBeenCalledWith(staleAccount.id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    expect(currentAccount.update).not.toHaveBeenCalled();
    expect(MailForward.destroy).not.toHaveBeenCalled();
    expect(MailForward.bulkCreate).not.toHaveBeenCalled();
  });
});

test('restore locks the row before resetting forwards', async () => {
  const account = {
    id: 'account-id',
    deletedAt: new Date(),
    uidNumber: 1,
    restore: jest.fn(),
    update: jest.fn(),
  };
  const restoredAccount = { id: account.id };
  MailAccount.findByPk
    .mockResolvedValueOnce(account)
    .mockResolvedValueOnce(restoredAccount);

  await expect(repo.restore(account, { uidNumber: 2 }, { expectedOwnerUidNumber: 1 }))
    .resolves.toBe(restoredAccount);

  expect(MailAccount.findByPk).toHaveBeenNthCalledWith(1, account.id, {
    paranoid: false,
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  expect(account.restore).toHaveBeenCalledWith({ transaction });
  expect(MailForward.destroy).toHaveBeenCalledWith({
    where: { mailAccountId: account.id },
    transaction,
  });
  expect(MailForward.bulkCreate).toHaveBeenCalledWith([], { transaction });
});

describe('restore rejects a stale request under the lock', () => {
  const stale = { id: 'account-id', deletedAt: new Date(), uidNumber: 1 };

  test.each([
    ['the row is gone', null],
    ['the row was already restored (e.g. transferred to another user)', { deletedAt: null, uidNumber: 2 }],
    ['the deleted row now belongs to someone else', { deletedAt: new Date(), uidNumber: 3 }],
  ])('%s', async (_case, current) => {
    const locked = current && { id: stale.id, ...current, restore: jest.fn(), update: jest.fn() };
    MailAccount.findByPk.mockResolvedValueOnce(locked);

    await expect(repo.restore(stale, { uidNumber: 1 }, { expectedOwnerUidNumber: 1 })).resolves.toBeNull();

    if (locked) {
      expect(locked.restore).not.toHaveBeenCalled();
      expect(locked.update).not.toHaveBeenCalled();
    }
    expect(MailForward.destroy).not.toHaveBeenCalled();
  });

  test('admins (no expected owner) may restore a deleted row owned by anyone', async () => {
    const locked = { id: stale.id, deletedAt: new Date(), uidNumber: 3, restore: jest.fn(), update: jest.fn() };
    MailAccount.findByPk.mockResolvedValueOnce(locked).mockResolvedValueOnce({ id: stale.id });
    await expect(repo.restore(stale, { uidNumber: 9 })).resolves.toEqual({ id: stale.id });
    expect(locked.restore).toHaveBeenCalled();
  });
});

describe('createAccountRequests', () => {
  test('plans against the locked row and applies via it', async () => {
    const locked = { id: 'account-id', uidNumber: 1, sendLimitDaily: 100, update: jest.fn() };
    MailAccount.findByPk.mockResolvedValueOnce(locked);
    ResourceRequest.create.mockImplementation(async (row) => row);
    const plan = jest.fn(() => ({ requests: [{ resourceType: 'mail_daily' }], appliedFields: { sendLimitDaily: 50 } }));

    const rows = await repo.createAccountRequests({ id: 'account-id' }, plan, { expectedOwnerUidNumber: 1 });

    expect(MailAccount.findByPk).toHaveBeenCalledWith('account-id', { transaction, lock: transaction.LOCK.UPDATE });
    expect(plan).toHaveBeenCalledWith(locked);
    expect(rows).toEqual([{ resourceType: 'mail_daily', mailAccountId: 'account-id' }]);
    expect(locked.update).toHaveBeenCalledWith({ sendLimitDaily: 50 }, { transaction });
  });

  test('returns null without writing when ownership changed', async () => {
    MailAccount.findByPk.mockResolvedValueOnce({ id: 'account-id', uidNumber: 2, update: jest.fn() });
    const plan = jest.fn();
    await expect(repo.createAccountRequests({ id: 'account-id' }, plan, { expectedOwnerUidNumber: 1 }))
      .resolves.toBeNull();
    expect(plan).not.toHaveBeenCalled();
    expect(ResourceRequest.create).not.toHaveBeenCalled();
  });
});

describe('update planLocked', () => {
  test('a throwing plan aborts before writing', async () => {
    const locked = { id: 'account-id', uidNumber: 1, update: jest.fn() };
    MailAccount.findByPk.mockResolvedValueOnce(locked);
    const planLocked = jest.fn(() => { throw new Error('approval_required'); });
    await expect(repo.update({ id: 'account-id' }, {}, undefined, { planLocked }))
      .rejects.toThrow('approval_required');
    expect(planLocked).toHaveBeenCalledWith(locked);
    expect(locked.update).not.toHaveBeenCalled();
    expect(ResourceRequest.create).not.toHaveBeenCalled();
  });

  test('records planned requests and applies their fields with the update', async () => {
    const locked = { id: 'account-id', uidNumber: 1, update: jest.fn() };
    MailAccount.findByPk.mockResolvedValueOnce(locked).mockResolvedValueOnce({ id: 'account-id' });
    const planLocked = () => ({
      requests: [{ resourceType: 'mail_daily', value: 500, status: 'approved' }],
      appliedFields: { sendLimitDaily: 500 },
    });
    await repo.update({ id: 'account-id' }, { description: 'x' }, undefined, { planLocked });
    expect(ResourceRequest.create).toHaveBeenCalledWith(
      { resourceType: 'mail_daily', value: 500, status: 'approved', mailAccountId: 'account-id' },
      { transaction },
    );
    expect(locked.update).toHaveBeenCalledWith({ description: 'x', sendLimitDaily: 500 }, { transaction });
  });
});

describe('approveAccountRequest', () => {
  const review = { reviewedBy: 'admin', reviewedAt: new Date(), adminComment: null };
  const fromValue = (v) => v;

  test('locks the request, applies the field and approves in one transaction', async () => {
    const request = { id: 7, status: 'pending', mailAccountId: 'account-id', value: 500, update: jest.fn() };
    const account = { id: 'account-id', update: jest.fn() };
    ResourceRequest.findByPk.mockResolvedValueOnce(request);
    MailAccount.findByPk.mockResolvedValueOnce(account);

    await expect(repo.approveAccountRequest(7, 'sendLimitDaily', fromValue, review)).resolves.toEqual({ request });

    expect(ResourceRequest.findByPk).toHaveBeenCalledWith(7, { transaction, lock: transaction.LOCK.UPDATE });
    expect(account.update).toHaveBeenCalledWith({ sendLimitDaily: 500 }, { transaction });
    expect(request.update).toHaveBeenCalledWith({ ...review, status: 'approved' }, { transaction });
  });

  test('a request reviewed concurrently is not applied', async () => {
    ResourceRequest.findByPk.mockResolvedValueOnce({ id: 7, status: 'denied', update: jest.fn() });
    await expect(repo.approveAccountRequest(7, 'sendLimitDaily', fromValue, review))
      .resolves.toEqual({ error: 'already_reviewed' });
    expect(MailAccount.findByPk).not.toHaveBeenCalled();
  });

  test('a deleted account leaves the request pending', async () => {
    const request = { id: 7, status: 'pending', mailAccountId: 'account-id', update: jest.fn() };
    ResourceRequest.findByPk.mockResolvedValueOnce(request);
    MailAccount.findByPk.mockResolvedValueOnce(null);
    await expect(repo.approveAccountRequest(7, 'sendLimitDaily', fromValue, review))
      .resolves.toEqual({ error: 'mail_account_not_found' });
    expect(request.update).not.toHaveBeenCalled();
  });
});
