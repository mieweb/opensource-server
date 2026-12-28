'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { Db } = require('../src/db');

test('resolveRecipients returns every traversed alias and the delivery targets', async () => {
  const db = Object.create(Db.prototype);
  let query;
  db.pool = {
    async query(sql, params) {
      query = { sql, params };
      return {
        rows: [
          { recipient: 'alias@example.com', delivery: 0 },
          { recipient: 'Middle@example.com', delivery: '0' },
          { recipient: 'final@example.net', delivery: 1 },
        ],
      };
    },
  };

  assert.deepEqual(await db.resolveRecipients('Alias@Example.COM'), {
    traversed: ['alias@example.com', 'middle@example.com', 'final@example.net'],
    delivery: ['final@example.net'],
  });
  assert.match(query.sql, /WITH RECURSIVE delivery_recipients/);
  assert.match(query.sql, /JOIN delivery_recipients r ON f\.source = r\.address/);
  assert.match(query.sql, /THEN 1 ELSE 0 END AS delivery/);
  assert.doesNotMatch(query.sql, /WHERE NOT EXISTS/); // intermediate aliases are returned too
  assert.deepEqual(query.params, ['alias@example.com']);
  // PostgreSQL: untyped $1 would resolve to text while the view column is
  // varchar (42804), so both CTE terms are pinned to text.
  assert.match(query.sql, /SELECT CAST\(\$1 AS TEXT\)/);
  assert.match(query.sql, /SELECT CAST\(f\.destination AS TEXT\)/);
});

test('resolveRecipients widens the recursive address column on MySQL', async () => {
  const db = Object.create(Db.prototype);
  db.dialect = 'mysql';
  let query;
  db.pool = {
    async query(sql, params) {
      query = { sql, params };
      return { rows: [] };
    },
  };

  await db.resolveRecipients('a@b.c');
  assert.match(query.sql, /SELECT CAST\(\$1 AS CHAR\(254\)\)/);
  assert.match(query.sql, /SELECT CAST\(f\.destination AS CHAR\(254\)\)/);
});

test('isSuppressed checks every resolved recipient with bound parameters', async () => {
  const db = Object.create(Db.prototype);
  let query;
  db.pool = {
    async query(sql, params) {
      query = { sql, params };
      return { rows: [{ hit: 1 }] };
    },
  };

  assert.equal(await db.isSuppressed('App@Example.COM', ['a@example.net', 'b@example.net']), true);
  assert.match(query.sql, /recipient IN \(\$2, \$3\)/);
  assert.deepEqual(query.params, ['app@example.com', 'a@example.net', 'b@example.net']);
});

/** Db with a recording fake pool returning `rows`. */
function fakeDb(rows = []) {
  const db = Object.create(Db.prototype);
  db.queries = [];
  db.pool = {
    async query(sql, params) {
      db.queries.push({ sql, params });
      return { rows };
    },
  };
  return db;
}

test('getSendUsage reads limits and window sums with placeholders in positional order', async () => {
  const db = fakeDb([{ account_id: 'acc-1', hourly_limit: 10, daily_limit: null, last_hour: '3', last_day: '42' }]);
  const hourSince = new Date('2026-12-15T11:00:00Z');
  const daySince = new Date('2026-12-14T12:00:00Z');

  assert.deepEqual(await db.getSendUsage('App@Example.COM', { hourSince, daySince }), {
    accountId: 'acc-1', hourlyLimit: 10, dailyLimit: null, lastHour: 3, lastDay: 42,
  });
  const [{ sql, params }] = db.queries;
  assert.match(sql, /FROM mail_send_limits_v l WHERE l\.sender = \$3/);
  // MySQL rewrites $n to `?` by position, so $1..$3 must appear in order.
  assert.deepEqual(sql.match(/\$\d+/g), ['$1', '$2', '$3']);
  assert.deepEqual(params, [hourSince, daySince, 'app@example.com']);
});

test('getSendUsage returns null for an unmanaged sender', async () => {
  assert.equal(await fakeDb([]).getSendUsage('ghost@example.com', { hourSince: new Date(), daySince: new Date() }), null);
});

test('recordSend and pruneSendEvents write mail_send_events with bound parameters', async () => {
  const db = fakeDb();
  const at = new Date('2026-12-15T12:00:00Z');
  await db.recordSend('acc-1', 3, at);
  await db.pruneSendEvents(at);
  assert.match(db.queries[0].sql, /^INSERT INTO mail_send_events \(account_id, recipients, sent_at\) VALUES \(\$1, \$2, \$3\)$/);
  assert.deepEqual(db.queries[0].params, ['acc-1', 3, at]);
  assert.equal(db.queries[1].sql, 'DELETE FROM mail_send_events WHERE sent_at < $1');
  assert.deepEqual(db.queries[1].params, [at]);
});
