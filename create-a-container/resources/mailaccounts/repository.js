const {
  MailAccount, MailForward, MailSuppression, ExternalDomain, User, Setting, ResourceRequest,
} = require('../../models');

// Always loaded with the owning user, domain (incl. mail gates) and forwards
// so the serializer can compose the address, send/receive state and
// forwarding set.
const INCLUDES = [
  {
    model: ExternalDomain,
    as: 'domain',
    attributes: ['id', 'name', 'mailEnabled', 'mailDnsVerified', 'mailMxVerified'],
  },
  { model: User, as: 'owner', attributes: ['uidNumber', 'uid'] },
  { model: MailForward, as: 'forwards', attributes: ['address'] },
];

async function findAll(where = {}) {
  return MailAccount.findAll({ where, include: INCLUDES, order: [['createdAt', 'DESC']] });
}

async function findById(id) {
  return MailAccount.findByPk(id, { include: INCLUDES });
}

async function findByAddress(externalDomainId, localPart, { includeDeleted = false } = {}) {
  return MailAccount.findOne({
    where: { externalDomainId, localPart },
    paranoid: !includeDeleted,
  });
}

async function create(fields) {
  const account = await MailAccount.create(fields);
  return findById(account.id);
}

/** Replace an account's forwarding set (empty array clears it). */
async function replaceForwards(account, forwards, transaction) {
  await MailForward.destroy({ where: { mailAccountId: account.id }, transaction });
  await MailForward.bulkCreate(
    forwards.map((address) => ({ mailAccountId: account.id, address })),
    { transaction },
  );
}

/** Bring a soft-deleted account back under a fresh owner/credentials while
 *  keeping its id — and therefore its MailSuppressions. Forwards are cleared:
 *  they belonged to the previous owner. Returns null when the row changed
 *  since the caller checked it (no longer deleted, e.g. restored and handed to
 *  another user, or now owned by someone other than expectedOwnerUidNumber). */
async function restore(account, fields, { expectedOwnerUidNumber } = {}) {
  return MailAccount.sequelize.transaction(async (transaction) => {
    const lockedAccount = await MailAccount.findByPk(account.id, {
      paranoid: false,
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!lockedAccount || !lockedAccount.deletedAt || (expectedOwnerUidNumber !== undefined
      && lockedAccount.uidNumber !== expectedOwnerUidNumber)) {
      return null;
    }
    await lockedAccount.restore({ transaction });
    await lockedAccount.update(fields, { transaction });
    await replaceForwards(lockedAccount, [], transaction);
    return MailAccount.findByPk(lockedAccount.id, { include: INCLUDES, transaction });
  });
}

/** Lock and reload an account inside `transaction`; null when it is gone or
 *  no longer owned by expectedOwnerUidNumber (when given). */
async function lockAccount(id, transaction, expectedOwnerUidNumber) {
  const lockedAccount = await MailAccount.findByPk(id, {
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (!lockedAccount || (expectedOwnerUidNumber !== undefined
    && lockedAccount.uidNumber !== expectedOwnerUidNumber)) {
    return null;
  }
  return lockedAccount;
}

/** `forwards` (optional) replaces the forwarding set atomically with the update.
 *  `planLocked(lockedAccount)` (optional) runs against the locked row: it may
 *  throw to abort, and returns { requests, appliedFields } — ResourceRequest
 *  rows to insert and extra fields to write in the same transaction. */
async function update(account, fields, forwards, { expectedOwnerUidNumber, planLocked } = {}) {
  const updated = await MailAccount.sequelize.transaction(async (transaction) => {
    const lockedAccount = await lockAccount(account.id, transaction, expectedOwnerUidNumber);
    if (!lockedAccount) return false;
    const { requests = [], appliedFields = {} } = planLocked ? planLocked(lockedAccount) : {};
    for (const request of requests) {
      await ResourceRequest.create({ ...request, mailAccountId: lockedAccount.id }, { transaction });
    }

    await lockedAccount.update({ ...fields, ...appliedFields }, { transaction });
    // Only skip when forwards is truly "not provided"; allow [] to clear.
    if (forwards !== undefined) await replaceForwards(lockedAccount, forwards, transaction);
    return true;
  });
  if (!updated) return null;
  return findById(account.id);
}

async function destroy(account) {
  // Paranoid model — soft delete. Suppressions survive so recreating the
  // address cannot shed its opt-outs (see service.createAccount).
  return account.destroy();
}

async function findDomain(id) {
  return ExternalDomain.findByPk(id);
}

async function findSendableDomains() {
  return ExternalDomain.findAll({
    where: { mailEnabled: true, mailDnsVerified: true },
    attributes: ['id', 'name'],
    order: [['name', 'ASC']],
  });
}

async function findSuppressions(mailAccountId) {
  return MailSuppression.findAll({
    where: { mailAccountId },
    order: [['createdAt', 'DESC']],
  });
}

async function findSuppression(mailAccountId, suppressionId) {
  return MailSuppression.findOne({ where: { id: suppressionId, mailAccountId } });
}

async function destroySuppression(suppression) {
  return suppression.destroy();
}

/** Insert mail-account ResourceRequests and write their auto-approved values
 *  atomically. `plan(lockedAccount)` returns { requests, appliedFields } so
 *  auto-approval is decided from the locked row, not a stale snapshot.
 *  Returns null when the account is gone or changed owner. */
async function createAccountRequests(account, plan, { expectedOwnerUidNumber } = {}) {
  return MailAccount.sequelize.transaction(async (transaction) => {
    const lockedAccount = await lockAccount(account.id, transaction, expectedOwnerUidNumber);
    if (!lockedAccount) return null;
    const { requests, appliedFields } = plan(lockedAccount);
    const rows = [];
    for (const request of requests) {
      rows.push(await ResourceRequest.create({ ...request, mailAccountId: account.id }, { transaction }));
    }
    if (Object.keys(appliedFields).length > 0) {
      await lockedAccount.update(appliedFields, { transaction });
    }
    return rows;
  });
}

/** Approve a pending mail-account request: lock the request, re-check it is
 *  still pending, write the account field and mark it reviewed, all in one
 *  transaction. Returns { error } ('already_reviewed' | 'not_found' |
 *  'mail_account_not_found') or { request }. */
async function approveAccountRequest(requestId, field, fromValue, review) {
  return MailAccount.sequelize.transaction(async (transaction) => {
    const request = await ResourceRequest.findByPk(requestId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!request) return { error: 'not_found' };
    if (request.status !== 'pending') return { error: 'already_reviewed' };
    const lockedAccount = await lockAccount(request.mailAccountId, transaction);
    if (!lockedAccount) return { error: 'mail_account_not_found' };
    await lockedAccount.update({ [field]: fromValue(request.value) }, { transaction });
    await request.update({ ...review, status: 'approved' }, { transaction });
    return { request };
  });
}

// Owner lookup by session uid (manifesto: cross-resource access moves behind
// the users service once resources/users/ exists).
async function findUserByUid(uid) {
  return User.findOne({ where: { uid } });
}

async function getSetting(key) {
  return Setting.get(key);
}

module.exports = {
  findAll,
  findById,
  findByAddress,
  create,
  restore,
  update,
  destroy,
  findDomain,
  findSendableDomains,
  findSuppressions,
  findSuppression,
  destroySuppression,
  createAccountRequests,
  approveAccountRequest,
  findUserByUid,
  getSetting,
};
