/**
 * Filter decision tests (node --test). Run `make deps` first — it copies the
 * canonical unsubscribe-token module from create-a-container.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { parseAddress, rcptDecision, bindRecipients, unsubscribeHeaders, isUnsubscribeHeader } = require('../src/filter');
const { verifyUnsubscribeToken } = require('../src/unsubscribe-token');

const key = { kid: 'a1b2c3d4', secret: crypto.randomBytes(32).toString('base64'), active: true };
const unsubscribe = { baseUrl: 'https://manager.example.com', keys: [key] };

// Mutable so tests can change a forward between RCPT and end of message.
// A source listed among its own destinations keeps a copy (as in mail_forwards_v).
let forwards;
const baseForwards = () => ({
  'alias@example.com': ['forward@example.com'],
  'forward@example.com': ['optedout@example.net'],
  'branch@example.com': ['safe@example.net', 'optedout@example.net'],
  'optedout-alias@example.com': ['safe@example.net'],
  // A -> B -> C where B opted out and forwards without keeping a copy.
  'chain-a@example.com': ['chain-b@example.com'],
  'chain-b@example.com': ['safe@example.net'],
  'keeper@example.com': ['keeper@example.com', 'safe@example.net'],
  'loop-a@example.com': ['loop-b@example.com'],
  'loop-b@example.com': ['loop-a@example.com'],
});
test.beforeEach(() => { forwards = baseForwards(); });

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

test('bindRecipients returns the checked delivery set, keeping copies', async () => {
  const bound = await bindRecipients(db, 'app@example.com', ['keeper@example.com', 'someone@example.net']);
  assert.equal(bound.action, 'continue');
  assert.deepEqual(bound.delivery.sort(), ['keeper@example.com', 'safe@example.net', 'someone@example.net']);
});

test('bindRecipients catches a forward repointed to a suppressed address after RCPT', async () => {
  assert.equal((await rcptDecision(db, 'app@example.com', 'chain-b-free@example.com')).action, 'continue');
  forwards['chain-b-free@example.com'] = ['optedout@example.net']; // edited before DATA ends
  const bound = await bindRecipients(db, 'app@example.com', ['chain-b-free@example.com']);
  assert.equal(bound.action, 'reject');
  assert.match(bound.message, /^5\.7\.1 /);
});

test('bindRecipients rejects a forwarding loop with no delivery address', async () => {
  const bound = await bindRecipients(db, 'app@example.com', ['loop-a@example.com']);
  assert.equal(bound.action, 'reject');
  assert.match(bound.message, /^5\.4\.6 /);
});

test('bindRecipients rejects a looped recipient even when another one resolves', async () => {
  const bound = await bindRecipients(db, 'app@example.com', ['loop-a@example.com', 'someone@example.net']);
  assert.equal(bound.action, 'reject');
  assert.match(bound.message, /^5\.4\.6 Forwarding loop for loop-a@example\.com$/);
});

test('bindRecipients DEFERS on DB failure (fail closed)', async () => {
  const broken = { async resolveRecipients() { throw Object.assign(new Error('down'), { code: 'ECONNRESET' }); } };
  const bound = await bindRecipients(broken, 'app@example.com', ['x@y.z']);
  assert.equal(bound.action, 'tempfail');
  assert.match(bound.message, /^4\.3\.0 /);
});

// Replies to our SRS Return-Path: Postfix no longer reverses them on submission.
const reverseSrs = async (address) => ({
  'srs0=h=tt=example.net=optedout@mail.example.com': 'optedout@example.net',
  'srs0=h=tt=example.net=sender@mail.example.com': 'sender@example.net',
}[address] ?? address);

test('SRS replies are suppression-checked as the original sender address', async () => {
  const hit = await rcptDecision(db, 'app@example.com', 'srs0=h=tt=example.net=optedout@mail.example.com', reverseSrs);
  assert.equal(hit.action, 'reject');
  const bound = await bindRecipients(db, 'app@example.com', ['srs0=h=tt=example.net=optedout@mail.example.com'], reverseSrs);
  assert.equal(bound.action, 'reject');
});

test('SRS replies are delivered to the reversed address', async () => {
  const bound = await bindRecipients(db, 'app@example.com', ['srs0=h=tt=example.net=sender@mail.example.com'], reverseSrs);
  assert.deepEqual(bound, { action: 'continue', delivery: ['sender@example.net'] });
});

test('an SRS lookup failure DEFERS (fail closed)', async () => {
  const down = async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); };
  assert.equal((await rcptDecision(db, 'app@example.com', 'x@y.z', down)).action, 'tempfail');
  assert.equal((await bindRecipients(db, 'app@example.com', ['x@y.z'], down)).action, 'tempfail');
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

test('unsubscribeHeaders token targets the bound forwarding destination', async () => {
  forwards['solo@example.com'] = ['dest@example.net'];
  const { delivery } = await bindRecipients(db, 'app@example.com', ['solo@example.com']);
  const headers = await unsubscribeHeaders({ db, unsubscribe }, 'app@example.com', delivery);
  const token = /\/u\/([A-Za-z0-9_-]+)>/.exec(headers[0].value)[1];
  assert.equal(verifyUnsubscribeToken(token, [key]).recipient, 'dest@example.net');
});

test('unsubscribeHeaders are omitted when forwards resolve to multiple recipients', async () => {
  const { delivery } = await bindRecipients(db, 'app@example.com', ['keeper@example.com']);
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
