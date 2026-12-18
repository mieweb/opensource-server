/**
 * Filter decision tests (node --test). Run `make deps` first — it copies the
 * canonical unsubscribe-token module from create-a-container.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const {
  DAY_MS, HOUR_MS, parseAddress, rcptDecision, sendLimitDecision, unsubscribeHeaders, isUnsubscribeHeader,
} = require('../src/filter');
const { verifyUnsubscribeToken } = require('../src/unsubscribe-token');

const key = { kid: 'a1b2c3d4', secret: crypto.randomBytes(32).toString('base64'), active: true };
const unsubscribe = { baseUrl: 'https://manager.example.com', keys: [key] };

// A source listed among its own destinations keeps a copy (as in mail_forwards_v).
const forwards = {
  'alias@example.com': ['forward@example.com'],
  'forward@example.com': ['optedout@example.net'],
  'branch@example.com': ['safe@example.net', 'optedout@example.net'],
  'optedout-alias@example.com': ['safe@example.net'],
  // A -> B -> C where B opted out and forwards without keeping a copy.
  'chain-a@example.com': ['chain-b@example.com'],
  'chain-b@example.com': ['safe@example.net'],
  'keeper@example.com': ['keeper@example.com', 'safe@example.net'],
  'solo@example.com': ['dest@example.net'],
};

const SUPPRESSED = new Set(['optedout@example.net', 'optedout-alias@example.com', 'chain-b@example.com']);

const db = {
  async getSender(address) {
    if (address === 'app@example.com') return { accountId: 'acc-1', unsubscribeHeaders: true };
    if (address === 'quiet@example.com') return { accountId: 'acc-2', unsubscribeHeaders: false };
    return null;
  },
  async resolveRecipients(address) {
    const pending = [address];
    const traversed = new Set();
    const delivery = new Set();
    while (pending.length) {
      const current = pending.pop();
      if (traversed.has(current)) continue;
      traversed.add(current);
      const destinations = forwards[current];
      if (!destinations || destinations.includes(current)) delivery.add(current);
      if (destinations) pending.push(...destinations.filter((d) => d !== current));
    }
    return { traversed: [...traversed], delivery: [...delivery] };
  },
  async isSuppressed(sender, recipient) {
    return sender === 'app@example.com' && recipient.some((r) => SUPPRESSED.has(r));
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

test('rcptDecision checks intermediate forward-only aliases (A -> B -> C, B opted out)', async () => {
  const hit = await rcptDecision(db, 'app@example.com', 'chain-a@example.com');
  assert.equal(hit.action, 'reject');
  assert.match(hit.message, /^5\.7\.1 /);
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

test('unsubscribeHeaders token targets the final forwarding destination', async () => {
  const { delivery } = await db.resolveRecipients('solo@example.com');
  const headers = await unsubscribeHeaders({ db, unsubscribe }, 'app@example.com', delivery);
  const token = /\/u\/([A-Za-z0-9_-]+)>/.exec(headers[0].value)[1];
  assert.equal(verifyUnsubscribeToken(token, [key]).recipient, 'dest@example.net');
});

test('unsubscribeHeaders are omitted when forwards resolve to multiple recipients', async () => {
  const { delivery } = await db.resolveRecipients('keeper@example.com');
  const headers = await unsubscribeHeaders({ db, unsubscribe }, 'app@example.com', delivery);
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

/** A db whose sender has the given limits and recipients already sent. */
function usageDb(usage) {
  const calls = [];
  return {
    calls,
    async getSendUsage(sender, windows) {
      calls.push({ sender, windows });
      return usage && { accountId: 'acc-1', ...usage };
    },
  };
}

test('sendLimitDecision continues under both limits and returns the account to record', async () => {
  const db = usageDb({ hourlyLimit: 10, dailyLimit: 100, lastHour: 9, lastDay: 50 });
  const now = new Date('2026-12-15T12:00:00Z');
  const decision = await sendLimitDecision(db, 'app@example.com', 0, now);
  assert.deepEqual(decision, { action: 'continue', accountId: 'acc-1' });
  assert.equal(db.calls[0].windows.hourSince.getTime(), now.getTime() - HOUR_MS);
  assert.equal(db.calls[0].windows.daySince.getTime(), now.getTime() - DAY_MS);
});

test('sendLimitDecision defers the recipient that would exceed the hourly limit', async () => {
  const db = usageDb({ hourlyLimit: 10, dailyLimit: 100, lastHour: 8, lastDay: 8 });
  // Two recipients already in flight (not yet recorded): 8 + 2 + 1 > 10.
  const decision = await sendLimitDecision(db, 'app@example.com', 2);
  assert.equal(decision.action, 'tempfail');
  assert.equal(decision.message, '4.7.1 Hourly sending limit reached (10 recipients per hour); try again later');
});

test('sendLimitDecision defers when the daily limit is reached', async () => {
  const db = usageDb({ hourlyLimit: 10, dailyLimit: 100, lastHour: 0, lastDay: 100 });
  const decision = await sendLimitDecision(db, 'app@example.com', 0);
  assert.equal(decision.action, 'tempfail');
  assert.match(decision.message, /^4\.7\.1 Daily sending limit reached \(100 recipients per 24 hours\)/);
});

test('sendLimitDecision treats null limits as unlimited', async () => {
  const db = usageDb({ hourlyLimit: null, dailyLimit: null, lastHour: 5000, lastDay: 90000 });
  assert.deepEqual(await sendLimitDecision(db, 'app@example.com', 500), { action: 'continue', accountId: 'acc-1' });
});

test('sendLimitDecision lets unmanaged senders through without accounting', async () => {
  assert.deepEqual(await sendLimitDecision(usageDb(null), 'ghost@example.com', 0), { action: 'continue' });
});

test('sendLimitDecision DEFERS on DB failure (fail closed)', async () => {
  const broken = { async getSendUsage() { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); } };
  const decision = await sendLimitDecision(broken, 'app@example.com', 0);
  assert.equal(decision.action, 'tempfail');
  assert.match(decision.message, /^4\.3\.0 /);
});
