/**
 * Pre-registered clients: Client ID Metadata Documents an administrator puts
 * in a directory, /etc/opensource-server/oauth-metadata.d by default
 * (OPENSOURCE_SERVER_OAUTH_METADATA_DIRECTORY overrides it). The package
 * ships mieweb-cli.json there, for `mieweb login`.
 *
 * They become static provider clients under their client_id URL, so the
 * manager never fetches them: they work on air-gapped managers, and they can
 * be device-only (response_types []), which a fetched document can't be yet
 * (CIMD draft-03 §6; oauth-wg/draft-ietf-oauth-client-id-metadata-document#131).
 *
 * Each file gets the same policy as a fetched document, and must be a public
 * client whose client_id is an https URL (consent and "Authorized apps" show
 * its host). A file that fails is skipped with a warning; the others still
 * load. Read once per process, so changes need a restart.
 */

const fs = require('fs');
const path = require('path');
const { metadataProblem } = require('./service/policy');

const DEFAULT_DIRECTORY = '/etc/opensource-server/oauth-metadata.d';

function metadataDirectory() {
  return process.env.OPENSOURCE_SERVER_OAUTH_METADATA_DIRECTORY || DEFAULT_DIRECTORY;
}

function isHttpsUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.hash && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * Why a document can't be pre-registered, or null. Missing members get the
 * provider's defaults (code flow, no secret), as they would when fetched.
 */
function documentProblem(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'is not a JSON object';
  if (!isHttpsUrl(doc.client_id)) return 'client_id must be an https URL';
  if ((doc.token_endpoint_auth_method ?? 'none') !== 'none' || doc.client_secret !== undefined) {
    return 'must be a public client (token_endpoint_auth_method "none", no client_secret)';
  }
  const responseTypes = doc.response_types ?? ['code'];
  const grants = doc.grant_types ?? ['authorization_code'];
  const uris = doc.redirect_uris ?? [];
  const policy = metadataProblem({ redirect_uris: uris, grant_types: grants });
  if (policy) return policy;
  if (!Array.isArray(responseTypes)) return 'response_types must be an array';
  if (responseTypes.some((t) => t !== 'code')) return 'the only response type is "code"';
  // RFC 7591 §2.1: the code response type and the authorization_code grant go together.
  if (responseTypes.includes('code') !== grants.includes('authorization_code')) {
    return 'response_types ["code"] and the authorization_code grant must be declared together';
  }
  if (responseTypes.length && !uris.length) return 'the code flow needs redirect_uris';
  return null;
}

/**
 * @param {string} [directory]
 * @returns {object[]} the valid documents, in file name order
 */
function loadPreregisteredClients(directory = metadataDirectory()) {
  let names;
  try {
    names = fs.readdirSync(directory).filter((name) => name.endsWith('.json')).sort();
  } catch (err) {
    console.warn(`OAuth: no pre-registered clients: ${directory}: ${err.code || err.message} (mieweb login needs mieweb-cli.json there)`);
    return [];
  }
  const clients = [];
  const ids = new Set();
  for (const name of names) {
    const file = path.join(directory, name);
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      console.warn(`OAuth: skipped ${file}: ${err.message}`);
      continue;
    }
    const problem = documentProblem(doc)
      ?? (ids.has(doc.client_id) ? `client_id ${doc.client_id} is already in another file` : null);
    if (problem) {
      console.warn(`OAuth: skipped ${file}: ${problem}`);
      continue;
    }
    ids.add(doc.client_id);
    clients.push(doc);
  }
  return clients;
}

let loaded;
/** The pre-registered clients, loaded on first use; copies, since the provider keeps what it's given. */
function preregisteredClients() {
  loaded ??= loadPreregisteredClients();
  return loaded.map((doc) => ({ ...doc }));
}

module.exports = { preregisteredClients, loadPreregisteredClients, documentProblem, DEFAULT_DIRECTORY };
