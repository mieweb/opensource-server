/**
 * Client secrets at /oauth/token and /oauth/revoke, before oidc-provider sees
 * them. Only owned clients (owned-clients.js) have one. It's stored hashed,
 * and the provider compares the presented secret with the stored value as-is,
 * so the presented secret is replaced by its hash. Owned clients are
 * registered with client_secret_basic; a secret sent in the form body
 * (client_secret_post) is moved to the Basic header, so either works.
 */

const { hashSecret } = require('./hash');

const formEncode = (s) => encodeURIComponent(s).replace(/%20/g, '+');
const formDecode = (s) => decodeURIComponent(s.replace(/\+/g, ' '));

/** RFC 6749 §2.3.1 Basic credentials, or undefined. */
function parseBasic(header) {
  if (typeof header !== 'string' || !header.startsWith('Basic ')) return undefined;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  if (sep < 0) return undefined;
  try {
    return { id: formDecode(decoded.slice(0, sep)), secret: formDecode(decoded.slice(sep + 1)) };
  } catch {
    return undefined;
  }
}

/**
 * @param {{ authorization?: string, body: object }} request
 * @returns {{ authorization?: string, body: object }} rewritten request parts
 */
function normalizeClientAuth({ authorization, body }) {
  const basic = parseBasic(authorization);
  const id = basic ? basic.id : body.client_id;
  const secret = basic ? basic.secret : body.client_secret;
  if (!id || !secret) return { authorization, body };

  const { client_id: _id, client_secret: _secret, ...rest } = body;
  return {
    authorization: `Basic ${Buffer.from(`${formEncode(id)}:${formEncode(hashSecret(secret))}`).toString('base64')}`,
    body: rest,
  };
}

module.exports = { normalizeClientAuth };
