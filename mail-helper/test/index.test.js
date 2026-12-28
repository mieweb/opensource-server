'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { SMFIR } = require('milter');

const { milterReply } = require('../src/index');

const text = (reply) => reply.data.toString('utf8').replace(/\0$/, '');

test('a rejection is a single REPLYCODE carrying its own enhanced status code', () => {
  const reply = milterReply({ action: 'reject', message: '5.7.1 Recipient has unsubscribed from app@example.com' });
  assert.strictEqual(reply.command, SMFIR.REPLYCODE);
  assert.strictEqual(text(reply), '550 5.7.1 Recipient has unsubscribed from app@example.com');
});

test('a tempfail is a single 451 REPLYCODE with a 4.x.x enhanced code', () => {
  const reply = milterReply({ action: 'tempfail', message: '4.3.0 Suppression lookup unavailable (ECONNREFUSED)' });
  assert.strictEqual(reply.command, SMFIR.REPLYCODE);
  assert.strictEqual(text(reply), '451 4.3.0 Suppression lookup unavailable (ECONNREFUSED)');
});

test('a send-limit deferral is a 451 4.7.1 REPLYCODE', () => {
  const reply = milterReply({
    action: 'tempfail',
    message: '4.7.1 Hourly sending limit reached (10 recipients per hour); try again later',
  });
  assert.strictEqual(text(reply), '451 4.7.1 Hourly sending limit reached (10 recipients per hour); try again later');
});
