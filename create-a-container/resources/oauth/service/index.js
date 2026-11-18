/**
 * Public API of the OAuth service. The protocol itself (authorize, token,
 * revocation, discovery, metadata documents) is oidc-provider (../provider.js);
 * these modules hold what's specific to the manager.
 */

module.exports = {
  ...require('./access-tokens'),
  ...require('./consent'),
  ...require('./grants'),
  ...require('./owned-clients'),
  ...require('./client-auth'),
  ...require('./metadata'),
  ...require('./sweep'),
  policy: require('./policy'),
};
