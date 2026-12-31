'use strict';

/**
 * OAuth device authorization grant (RFC 8628): `mieweb login` signs in with
 * oidc-provider's device flow. The provider looks a pending DeviceCode up by
 * the short code the user types in the browser, so that code gets its own
 * indexed column. Only DeviceCode rows set it.
 */

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('OAuthPayloads', 'userCode', {
      type: Sequelize.STRING(32),
      allowNull: true,
    });
    await queryInterface.addIndex('OAuthPayloads', ['model', 'userCode'], { name: 'oauth_payloads_model_user_code' });
  },

  async down(queryInterface) {
    await queryInterface.removeIndex('OAuthPayloads', 'oauth_payloads_model_user_code');
    await queryInterface.removeColumn('OAuthPayloads', 'userCode');
    // SQLite removes a column by rebuilding the table, which drops its
    // indexes; put back the ones 20261118000000-create-oauth-tables made.
    if (queryInterface.sequelize.getDialect() === 'sqlite') {
      const existing = new Set((await queryInterface.showIndex('OAuthPayloads')).map((i) => i.name));
      for (const [fields, name] of [
        [['grantId'], 'oauth_payloads_grant_id'],
        [['model', 'uid'], 'oauth_payloads_model_uid'],
        [['model', 'accountId'], 'oauth_payloads_model_account'],
        [['clientId'], 'oauth_payloads_client_id'],
        [['expiresAt'], 'oauth_payloads_expires_at'],
      ]) {
        if (!existing.has(name)) await queryInterface.addIndex('OAuthPayloads', fields, { name });
      }
    }
  },
};
