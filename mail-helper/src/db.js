/**
 * Thin dialect-agnostic access to the mail views (mail_senders_v,
 * mail_suppressions_v, mail_forwards_v, mail_send_limits_v) as the
 * mail_postfix role, plus mail_send_events — the one table it writes
 * (send-limit accounting). No host means the local unix socket (Postgres
 * peer / MariaDB socket auth — no password).
 */

'use strict';

class Db {
  constructor(cfg) {
    this.dialect = cfg.dialect;
    if (cfg.dialect === 'mysql') {
      const mysql = require('mysql2/promise');
      const pool = mysql.createPool({
        ...(cfg.host ? { host: cfg.host, port: cfg.port ?? 3306 } : { socketPath: '/var/run/mysqld/mysqld.sock' }),
        user: cfg.user,
        ...(cfg.password ? { password: cfg.password } : {}),
        database: cfg.database,
        connectionLimit: 5,
      });
      this.pool = {
        async query(sql, params) {
          const [rows] = await pool.query(sql.replace(/\$\d+/g, '?'), params);
          return { rows };
        },
      };
    } else {
      const { Pool } = require('pg');
      this.pool = new Pool({
        ...(cfg.host ? { host: cfg.host, port: cfg.port ?? 5432 } : { host: '/var/run/postgresql' }),
        user: cfg.user,
        ...(cfg.password ? { password: cfg.password } : {}),
        database: cfg.database ?? undefined,
        max: 5,
      });
    }
  }

  /** Sender account info, or null when the address is not a managed sender. */
  async getSender(address) {
    const { rows } = await this.pool.query(
      'SELECT account_id, unsubscribe_headers FROM mail_senders_v WHERE sender = $1',
      [String(address).toLowerCase()],
    );
    if (!rows[0]) return null;
    const raw = rows[0].unsubscribe_headers; // boolean on Postgres, 0/1 on MySQL
    return {
      accountId: String(rows[0].account_id),
      unsubscribeHeaders: raw === true || raw === 1 || raw === '1',
    };
  }

  /** Resolve a recipient through local forwarding aliases. `traversed` is every
   * address mail to it passes through (itself included); `delivery` is where
   * it lands (no further forwards, or kept as a copy). */
  async resolveRecipients(recipient) {
    // Pin both terms of the recursive CTE to one explicit type. MySQL infers
    // the column width from the anchor value, so widen it to the longest valid
    // address. PostgreSQL resolves an untyped $1 anchor to text while
    // mail_forwards_v.destination is varchar, which fails with 42804
    // ("type text in non-recursive term but type character varying overall").
    const asAddress = this.dialect === 'mysql'
      ? (expr) => `CAST(${expr} AS CHAR(254))`
      : (expr) => `CAST(${expr} AS TEXT)`;
    const { rows } = await this.pool.query(
      `WITH RECURSIVE delivery_recipients(address) AS (
        SELECT ${asAddress('$1')}
        UNION
        SELECT ${asAddress('f.destination')}
        FROM mail_forwards_v f
        JOIN delivery_recipients r ON f.source = r.address
      )
      SELECT DISTINCT r.address AS recipient,
        CASE WHEN NOT EXISTS (
          SELECT 1 FROM mail_forwards_v f
          WHERE f.source = r.address AND f.destination <> f.source
        )
        OR EXISTS (
          SELECT 1 FROM mail_forwards_v f
          WHERE f.source = r.address AND f.destination = f.source
        ) THEN 1 ELSE 0 END AS delivery
      FROM delivery_recipients r`,
      [String(recipient).toLowerCase()],
    );
    const address = (row) => String(row.recipient).toLowerCase();
    return {
      traversed: rows.map(address),
      delivery: rows.filter((row) => Number(row.delivery) === 1).map(address),
    };
  }

  async isSuppressed(sender, recipient) {
    const recipients = [...new Set((Array.isArray(recipient) ? recipient : [recipient])
      .map((address) => String(address).toLowerCase()))];
    if (recipients.length === 0) return false;
    const recipientParams = recipients.map((_, index) => `$${index + 2}`).join(', ');
    const { rows } = await this.pool.query(
      `SELECT 1 AS hit FROM mail_suppressions_v WHERE sender = $1 AND recipient IN (${recipientParams})`,
      [String(sender).toLowerCase(), ...recipients],
    );
    return rows.length > 0;
  }

  /** Limits and recipients sent since each window start, or null when the
   * address is not a managed sender. Placeholders appear in numeric order:
   * the MySQL adapter rewrites $n to positional `?`. */
  async getSendUsage(sender, { hourSince, daySince }) {
    const { rows } = await this.pool.query(
      `SELECT l.account_id, l.hourly_limit, l.daily_limit,
        (SELECT COALESCE(SUM(e.recipients), 0) FROM mail_send_events e
          WHERE e.account_id = l.account_id AND e.sent_at > $1) AS last_hour,
        (SELECT COALESCE(SUM(e.recipients), 0) FROM mail_send_events e
          WHERE e.account_id = l.account_id AND e.sent_at > $2) AS last_day
      FROM mail_send_limits_v l WHERE l.sender = $3`,
      [hourSince, daySince, String(sender).toLowerCase()],
    );
    if (!rows[0]) return null;
    const limit = (value) => (value === null || value === undefined ? null : Number(value));
    return {
      accountId: String(rows[0].account_id),
      hourlyLimit: limit(rows[0].hourly_limit),
      dailyLimit: limit(rows[0].daily_limit),
      // SUM is bigint/decimal — a string on both drivers.
      lastHour: Number(rows[0].last_hour),
      lastDay: Number(rows[0].last_day),
    };
  }

  async recordSend(accountId, recipients, sentAt) {
    await this.pool.query(
      'INSERT INTO mail_send_events (account_id, recipients, sent_at) VALUES ($1, $2, $3)',
      [accountId, recipients, sentAt],
    );
  }

  /** Drop events older than the longest window. */
  async pruneSendEvents(before) {
    await this.pool.query('DELETE FROM mail_send_events WHERE sent_at < $1', [before]);
  }
}

module.exports = { Db };
