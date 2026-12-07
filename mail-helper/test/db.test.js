'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { Db } = require('../src/db');

test('resolveRecipients queries chained forwarding targets recursively', async () => {
  const db = Object.create(Db.prototype);
  let query;
  db.pool = {
    async query(sql, params) {
      query = { sql, params };
      return { rows: [{ recipient: 'final@example.net' }] };
    },
  };

  assert.deepEqual(await db.resolveRecipients('Alias@Example.COM'), ['final@example.net']);
  assert.match(query.sql, /WITH RECURSIVE delivery_recipients/);
  assert.match(query.sql, /JOIN delivery_recipients r ON f\.source = r\.address/);
  assert.deepEqual(query.params, ['alias@example.com']);
  assert.doesNotMatch(query.sql, /CAST/);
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
