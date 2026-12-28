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
