'use strict';

/**
 * Outbound send limits for mail accounts, raised through resource requests.
 *
 *   MailAccounts.sendLimitHourly / sendLimitDaily
 *                       max recipients per rolling hour / 24 hours; null =
 *                       unlimited. Accounts owned by non-admins are
 *                       backfilled to the 10/100 baseline (who created an
 *                       existing account is not recorded, only its owner).
 *   mail_send_limits_v  sender, account_id, hourly_limit, daily_limit for
 *                       can-send accounts (opensource-mail-helper checks it at
 *                       RCPT on the submission ports)
 *   mail_send_events    account_id, recipients, sent_at — one row per accepted
 *                       submission, written and pruned (>24 h) by
 *                       opensource-mail-helper; the only table the
 *                       mail_postfix role can write
 *   ResourceRequests    siteId/hostname become nullable; mailAccountId targets
 *                       a MailAccount for the mail_hourly/mail_daily types
 */

const BASELINE = { hourly: 10, daily: 100 };

// Dialect fragments mirroring 20261008000006-create-mail-views, duplicated
// on purpose: applied migrations are frozen, so later ones never import them.
function quoting(dialect) {
  const mysql = dialect === 'mysql' || dialect === 'mariadb';
  return {
    mysql,
    q: mysql ? (s) => `\`${s}\`` : (s) => `"${s}"`,
    cat: mysql ? (...parts) => `CONCAT(${parts.join(', ')})` : (...parts) => parts.join(' || '),
  };
}

function sendLimitsViewSql(dialect) {
  const { q, cat } = quoting(dialect);
  const address = `LOWER(${cat(`ma.${q('localPart')}`, "'@'", `ed.${q('name')}`)})`;
  const canSend = `(ed.${q('mailEnabled')} AND ed.${q('mailDnsVerified')})`;
  return (
    'CREATE VIEW mail_send_limits_v AS ' +
    `SELECT ${address} AS sender, ma.${q('id')} AS account_id, ` +
    `ma.${q('sendLimitHourly')} AS hourly_limit, ma.${q('sendLimitDaily')} AS daily_limit ` +
    `FROM ${q('MailAccounts')} ma ` +
    `JOIN ${q('ExternalDomains')} ed ON ed.${q('id')} = ma.${q('externalDomainId')} ` +
    `JOIN ${q('Users')} u ON u.${q('uidNumber')} = ma.${q('uidNumber')} AND u.${q('status')} = 'active' ` +
    `WHERE ma.${q('deletedAt')} IS NULL AND ma.${q('enabled')} AND ${canSend}`
  );
}

function backfillSql(dialect) {
  const { q } = quoting(dialect);
  return (
    `UPDATE ${q('MailAccounts')} SET ${q('sendLimitHourly')} = ${BASELINE.hourly}, ` +
    `${q('sendLimitDaily')} = ${BASELINE.daily} ` +
    `WHERE ${q('uidNumber')} NOT IN (` +
    `SELECT ug.${q('uidNumber')} FROM ${q('UserGroups')} ug ` +
    `JOIN ${q('Groups')} g ON g.${q('gidNumber')} = ug.${q('gidNumber')} WHERE g.${q('isAdmin')})`
  );
}

function grantSql(queryInterface) {
  const dialect = queryInterface.sequelize.getDialect();
  if (dialect === 'postgres') {
    return [
      'GRANT SELECT ON mail_send_limits_v TO mail_postfix',
      'GRANT SELECT, INSERT, DELETE ON mail_send_events TO mail_postfix',
    ];
  }
  if (dialect === 'mysql' || dialect === 'mariadb') {
    const db = queryInterface.sequelize.config.database;
    return [
      `GRANT SELECT ON \`${db}\`.mail_send_limits_v TO 'mail_postfix'@'%'`,
      `GRANT SELECT, INSERT, DELETE ON \`${db}\`.mail_send_events TO 'mail_postfix'@'%'`,
    ];
  }
  return [];
}

// Without `references`, Postgres/MySQL alter only nullability and keep the
// existing siteId FK (passing it would add a duplicate — the Sequelize
// changeColumn bug noted in 20260218000001). SQLite rebuilds the table from
// the given definition, so it must restate the FK, and goes last so the
// hostname rebuild cannot drop it.
async function setContainerTargetNullable(queryInterface, Sequelize, allowNull) {
  await queryInterface.changeColumn('ResourceRequests', 'hostname', { type: Sequelize.STRING(255), allowNull });
  const siteFk = queryInterface.sequelize.getDialect() === 'sqlite'
    ? { references: { model: 'Sites', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'CASCADE' }
    : {};
  await queryInterface.changeColumn('ResourceRequests', 'siteId', { type: Sequelize.INTEGER, allowNull, ...siteFk });
}

module.exports = {
  async up(queryInterface, Sequelize) {
    const dialect = queryInterface.sequelize.getDialect();

    await queryInterface.addColumn('MailAccounts', 'sendLimitHourly', { type: Sequelize.INTEGER, allowNull: true });
    await queryInterface.addColumn('MailAccounts', 'sendLimitDaily', { type: Sequelize.INTEGER, allowNull: true });
    await queryInterface.sequelize.query(backfillSql(dialect));
    await queryInterface.sequelize.query(sendLimitsViewSql(dialect));

    await queryInterface.createTable('mail_send_events', {
      account_id: { type: Sequelize.UUID, allowNull: false },
      recipients: { type: Sequelize.INTEGER, allowNull: false },
      sent_at: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex('mail_send_events', ['account_id', 'sent_at'], {
      name: 'mail_send_events_account_sent_at',
    });
    await queryInterface.addIndex('mail_send_events', ['sent_at'], { name: 'mail_send_events_sent_at' });

    await setContainerTargetNullable(queryInterface, Sequelize, true);
    await queryInterface.addColumn('ResourceRequests', 'mailAccountId', {
      type: Sequelize.UUID,
      allowNull: true,
      references: { model: 'MailAccounts', key: 'id' },
      onDelete: 'CASCADE',
    });
    await queryInterface.addIndex('ResourceRequests', ['mailAccountId'], {
      name: 'resource_requests_mail_account',
    });

    for (const grant of grantSql(queryInterface)) {
      try {
        await queryInterface.sequelize.query(grant);
      } catch (err) {
        console.warn(`add-mail-send-limits: could not grant (${err.message}). Once the mail_* roles exist, run as a privileged DB user:\n${grant}`);
      }
    }
  },

  async down(queryInterface, Sequelize) {
    await queryInterface.removeIndex('ResourceRequests', 'resource_requests_mail_account');
    await queryInterface.removeColumn('ResourceRequests', 'mailAccountId');
    // Mail requests have no container target and cannot survive NOT NULL.
    await queryInterface.bulkDelete('ResourceRequests', { siteId: null });
    await setContainerTargetNullable(queryInterface, Sequelize, false);

    await queryInterface.dropTable('mail_send_events');
    await queryInterface.sequelize.query('DROP VIEW IF EXISTS mail_send_limits_v');
    await queryInterface.removeColumn('MailAccounts', 'sendLimitDaily');
    await queryInterface.removeColumn('MailAccounts', 'sendLimitHourly');
  },
};
