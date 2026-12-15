jest.mock('../../../models', () => ({
  MailAccount: {
    sequelize: { transaction: jest.fn() },
    findByPk: jest.fn(),
  },
  MailForward: {
    destroy: jest.fn(),
    bulkCreate: jest.fn(),
  },
}));

const { MailAccount, MailForward } = require('../../../models');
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
