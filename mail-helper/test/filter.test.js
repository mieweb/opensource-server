/**
 * Filter decision tests (node --test). Run `make deps` first — it copies the
 * canonical unsubscribe-token module from create-a-container.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { parseAddress, rcptDecision, unsubscribeHeaders, isUnsubscribeHeader } = require('../src/filter');
const { verifyUnsubscribeToken } = require('../src/unsubscribe-token');

const key = { kid: 'a1b2c3d4', secret: crypto.randomBytes(32).toString('base64'), active: true };
const unsubscribe = { baseUrl: 'https://manager.example.com', keys: [key] };

const forwards = {
  'alias@example.com': ['forward@example.com'],
  'forward@example.com': ['optedout@example.net'],
  'branch@example.com': ['safe@example.net', 'optedout@example.net'],
  'optedout-alias@example.com': ['safe@example.net'],
};

const db = {
  async getSender(address) {
    if (address === 'app@example.com') return { accountId: 'acc-1', unsubscribeHeaders: true };
    if (address === 'quiet@example.com') return { accountId: 'acc-2', unsubscribeHeaders: false };
    return null;
  },
  async resolveRecipients(address) {
    const pending = [address];
    const resolved = new Set();
    const deliveryRecipients = new Set();
    while (pending.length) {
      const current = pending.pop();
      if (resolved.has(current)) continue;
      resolved.add(current);
      const destinations = forwards[current];
      if (destinations) pending.push(...destinations);
      else deliveryRecipients.add(current);
    }
    return [...deliveryRecipients];
  },
  async isSuppressed(sender, recipient) {
    return sender === 'app@example.com'
      && recipient.some((r) => r === 'optedout@example.net' || r === 'optedout-alias@example.com');
  },
};

test('parseAddress normalizes envelope forms', () => {
  assert.equal(parseAddress('<App@Example.COM>'), 'app@example.com');
  assert.equal(parseAddress('app@example.com SIZE=1024'), 'app@example.com');
  assert.equal(parseAddress('<>'), '');
});

test('rcptDecision rejects suppressed recipients with 5.7.1', async () => {
  const hit = await rcptDecision(db, 'app@example.com', 'optedout@example.net');
  assert.equal(hit.action, 'reject');
  assert.match(hit.message, /^5\.7\.1 /);

  const miss = await rcptDecision(db, 'app@example.com', 'someone@example.net');
  assert.equal(miss.action, 'continue');
});

test('rcptDecision checks suppression on a chained forward destination', async () => {
  const hit = await rcptDecision(db, 'app@example.com', 'alias@example.com');
  assert.equal(hit.action, 'reject');
  assert.match(hit.message, /^5\.7\.1 /);
});

test('rcptDecision checks every destination of a forwarding branch', async () => {
  const hit = await rcptDecision(db, 'app@example.com', 'branch@example.com');
  assert.equal(hit.action, 'reject');
});

test('rcptDecision keeps suppressions on an address that became a forward-only alias', async () => {
  const hit = await rcptDecision(db, 'app@example.com', 'optedout-alias@example.com');
  assert.equal(hit.action, 'reject');
});

test('rcptDecision rejects a null envelope sender', async () => {
  const decision = await rcptDecision(db, '', 'optedout@example.net');
  assert.equal(decision.action, 'reject');
  assert.match(decision.message, /^5\.7\.1 /);
});

test('rcptDecision DEFERS on DB failure (fail closed)', async () => {
  const broken = { async isSuppressed() { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); } };
  const decision = await rcptDecision(broken, 'app@example.com', 'x@y.z');
  assert.equal(decision.action, 'tempfail');
  assert.match(decision.message, /^4\.3\.0 /);
});

test('unsubscribeHeaders adds tokenized headers for one opted-in recipient', async () => {
  const headers = await unsubscribeHeaders({ db, unsubscribe }, 'app@example.com', ['someone@example.net']);
  assert.equal(headers.length, 2);
  assert.match(headers[0].value, /^<https:\/\/manager\.example\.com\/u\/[A-Za-z0-9_-]+>$/);
  assert.equal(headers[1].value, 'List-Unsubscribe=One-Click');
});

test('unsubscribeHeaders token targets the resolved forwarding destination', async () => {
  const headers = await unsubscribeHeaders({ db, unsubscribe }, 'app@example.com', ['alias@example.com']);
  const token = /\/u\/([A-Za-z0-9_-]+)>/.exec(headers[0].value)[1];
  assert.equal(verifyUnsubscribeToken(token, [key]).recipient, 'optedout@example.net');
});

test('unsubscribeHeaders are omitted when forwards resolve to multiple recipients', async () => {
  const headers = await unsubscribeHeaders({ db, unsubscribe }, 'app@example.com', ['branch@example.com']);
  assert.deepEqual(headers, []);
});

test('unsubscribeHeaders is skipped when not applicable', async () => {
  const cases = [
    [{ db, unsubscribe }, 'quiet@example.com', ['r@x.y']], // account opted out
    [{ db, unsubscribe }, 'ghost@example.com', ['r@x.y']], // not a managed sender
    [{ db, unsubscribe }, 'app@example.com', ['a@x.y', 'b@x.y']], // tokens are per-recipient
    [{ db, unsubscribe: { baseUrl: null, keys: [key] } }, 'app@example.com', ['r@x.y']],
    [{ db, unsubscribe: { baseUrl: 'https://m', keys: [] } }, 'app@example.com', ['r@x.y']],
  ];
  for (const [deps, sender, recipients] of cases) {
    assert.deepEqual(await unsubscribeHeaders(deps, sender, recipients), []);
  }
});

test('isUnsubscribeHeader matches both owned header names, case-insensitive', () => {
  assert.ok(isUnsubscribeHeader('List-Unsubscribe'));
  assert.ok(isUnsubscribeHeader('list-unsubscribe-post'));
  assert.ok(!isUnsubscribeHeader('List-Id'));
});
