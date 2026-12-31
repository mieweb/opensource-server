/**
 * oidc-provider adapter over the OAuthPayloads table.
 *
 * Secrets at rest, mirroring ApiKey:
 *   - token-like records (access/refresh tokens, codes, device codes,
 *     client-credentials tokens) are keyed by SHA-256 of the token value, and
 *     the value inside the payload (`jti`) is replaced by the same hash, so
 *     the table never holds a usable token.
 *
 * Device codes (RFC 8628) are also looked up by the short user code typed in
 * the browser, without the device code itself. That record comes back with
 * `jti` set to HASHED_JTI + its stored key, so the provider's later saves
 * and finds (keyed by that jti) reach the same row without the plaintext.
 */

const repo = require('./repository');
const { sha256 } = require('./service/hash');

const HASHED_ID_MODELS = new Set([
  'AccessToken', 'RefreshToken', 'AuthorizationCode', 'ClientCredentials', 'DeviceCode',
]);
/** Marks a jti that is already the stored key (provider-generated ids never contain ':'). */
const HASHED_JTI = 'hashed:';

const toDate = (epochSec) => (epochSec ? new Date(epochSec * 1000) : null);

/** Stored key for a token value, or for a jti handed out by findByUserCode. */
function hashedKey(id) {
  return typeof id === 'string' && id.startsWith(HASHED_JTI) ? id.slice(HASHED_JTI.length) : sha256(id);
}

class SequelizeAdapter {
  constructor(model) {
    this.model = model;
  }

  key(id) {
    return HASHED_ID_MODELS.has(this.model) ? hashedKey(id) : id;
  }

  async upsert(id, payload, expiresIn) {
    let stored = payload;
    if (HASHED_ID_MODELS.has(this.model) && payload.jti) {
      // The payload carries the token value as `jti`; keep only its hash.
      stored = { ...payload, jti: hashedKey(payload.jti) };
    }
    await repo.upsertRecord(this.model, this.key(id), {
      payload: stored,
      grantId: payload.grantId || null,
      uid: payload.uid || null,
      ...(payload.accountId ? { accountId: payload.accountId } : {}),
      clientId: payload.clientId || payload.client_id || null,
      ...(this.model === 'DeviceCode' ? { userCode: payload.userCode || null } : {}),
      expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : toDate(payload.exp),
    });
  }

  async find(id) {
    const row = await repo.findRecord(this.model, this.key(id));
    if (!row) return undefined;
    // The caller presented the token, so its value can be put back.
    return HASHED_ID_MODELS.has(this.model) ? { ...unwrap(row), jti: id } : unwrap(row);
  }

  async findByUid(uid) {
    const row = await repo.findRecordBy(this.model, 'uid', uid);
    return row ? unwrap(row) : undefined;
  }

  /** DeviceCode by the normalized user code; the provider compares it with the payload's too. */
  async findByUserCode(userCode) {
    if (this.model !== 'DeviceCode' || typeof userCode !== 'string' || !userCode) return undefined;
    const row = await repo.findRecordBy(this.model, 'userCode', userCode);
    return row ? { ...unwrap(row), jti: `${HASHED_JTI}${row.id}` } : undefined;
  }

  async consume(id) {
    const row = await repo.findRecord(this.model, this.key(id));
    if (!row) return;
    const consumed = Math.floor(Date.now() / 1000);
    await row.update({ payload: { ...row.payload, consumed }, consumedAt: new Date() });
  }

  async destroy(id) {
    await repo.destroyRecord(this.model, this.key(id));
  }

  async revokeByGrantId(grantId) {
    await repo.destroyModelByGrantId(this.model, grantId);
  }
}

// Expiry is checked by the provider (it reads `exp` from the payload), which
// lets callers tell "expired" from "unknown"; the sweep deletes old rows.
function unwrap(row) {
  return row.payload;
}

module.exports = { SequelizeAdapter, HASHED_ID_MODELS };
