'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { SendReservations } = require('../src/reservations');
const { sendLimitDecision } = require('../src/filter');

test('reserve returns what was held before and release frees it', () => {
  const r = new SendReservations();
  assert.equal(r.reserve('a@example.com'), 0);
  assert.equal(r.reserve('a@example.com'), 1);
  assert.equal(r.reserve('b@example.com'), 0);
  r.release('a@example.com', 2);
  assert.equal(r.reserve('a@example.com'), 0);
  r.release('a@example.com', 5); // over-release never goes negative
  assert.equal(r.reserve('a@example.com'), 0);
});

test('parallel connections cannot both take the last slot of a limit', async () => {
  const r = new SendReservations();
  // Both checks read the same recorded usage before either is recorded.
  const db = {
    async getSendUsage() {
      await new Promise((resolve) => setImmediate(resolve));
      return { accountId: 'acc-1', hourlyLimit: 10, dailyLimit: 100, lastHour: 9, lastDay: 9 };
    },
  };
  const [first, second] = await Promise.all([
    sendLimitDecision(db, 'app@example.com', r.reserve('app@example.com')),
    sendLimitDecision(db, 'app@example.com', r.reserve('app@example.com')),
  ]);
  assert.equal(first.action, 'continue');
  assert.equal(second.action, 'tempfail');
  assert.match(second.message, /^4\.7\.1 Hourly/);
});
