/**
 * Consent: what the consent page shows about a client, and recording the
 * user's approval as an oidc-provider Grant.
 */

const repo = require('../repository');
const { SCOPE, SCOPE_DESCRIPTIONS, isLoopbackRedirect } = require('./policy');

/** Where the browser goes after consent: scheme + host, and whether it's this computer. */
function describeRedirect(uri) {
  const u = new URL(uri);
  return { display: `${u.protocol}//${u.host}`, loopback: isLoopbackRedirect(uri) };
}

/** The scopes being requested, as the consent page lists them (unknown ones were refused earlier). */
function describeScopes(scope) {
  return String(scope ?? '').split(/\s+/).filter((s) => SCOPE_DESCRIPTIONS[s])
    .map((s) => ({ scope: s, ...SCOPE_DESCRIPTIONS[s] }));
}

/**
 * Display info for a client, also stored with each grant so "Authorized apps"
 * can show it. Every client reaching consent is a Client ID Metadata Document
 * client (no dynamic registration): its client_id is an https URL, the host is
 * what's verified, and it isn't persisted as a client.
 */
async function describeClient(provider, clientId) {
  const client = await provider.Client.find(clientId);
  return {
    clientId,
    clientName: client?.clientName || 'Unnamed application',
    identifiedBy: new URL(clientId).host,
    redirectUris: client?.redirectUris || [],
  };
}

/**
 * The user approved: grant the scope for every resource requested, and keep
 * the client's display info on the grant.
 *
 * @param {Provider} provider
 * @param {object} details interactionDetails() result
 * @param {string} uid manager username
 * @returns {Promise<string>} grantId
 */
async function approve(provider, details, uid) {
  const clientId = details.params.client_id;
  const grant = new provider.Grant({ accountId: uid, clientId });
  const { missingResourceScopes = {} } = details.prompt.details || {};
  grant.addOIDCScope(SCOPE);
  for (const indicator of Object.keys(missingResourceScopes)) grant.addResourceScope(indicator, SCOPE);
  const grantId = await grant.save();
  await repo.setMeta('Grant', grantId, await describeClient(provider, clientId));
  return grantId;
}

module.exports = { describeClient, describeRedirect, describeScopes, approve };
