/**
 * Hashing for OAuth secrets at rest (tokens, codes, owned clients' secrets).
 *
 * SHA-256, not argon2 like ApiKey: these secrets are 256-bit random values,
 * so a slow password hash adds no brute-force resistance and would cost
 * tens of milliseconds on every /mcp and /api/v1 request.
 */

const crypto = require('crypto');

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

/** Stored form of an owned client's secret, also what the provider compares (client-auth.js). */
function hashSecret(secret) {
  return `sha256:${sha256(secret)}`;
}

module.exports = { sha256, hashSecret };
