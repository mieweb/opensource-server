/**
 * Filter decisions, kept free of milter/server plumbing so they are unit
 * testable. The milter runs pre-queue on the submission ports only, where
 * reject_sender_login_mismatch enforces envelope sender == SASL login, except
 * for the null reverse path, which is rejected explicitly below.
 */

'use strict';

const { createUnsubscribeToken } = require('./unsubscribe-token');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Envelope address normalization: strip <>, ESMTP params, case. */
function parseAddress(raw) {
  const first = String(raw ?? '').trim().split(/\s+/)[0] ?? '';
  const match = /<([^>]*)>/.exec(first);
  return (match ? match[1] : first).trim().toLowerCase();
}

const suppressedMessage = (sender) => `5.7.1 Recipient has unsubscribed from ${sender}`;
const lookupFailedMessage = (err) => `4.3.0 Suppression lookup unavailable (${err.code ?? 'db error'})`;

/**
 * RCPT decision: reject recipients who unsubscribed from this sender. A DB
 * failure DEFERS (fail closed) — delivering to someone who opted out would
 * break the synchronous suppression guarantee, so Postfix must retry.
 *
 * @returns {Promise<{action: 'continue'|'reject'|'tempfail', message?: string}>}
 */
async function rcptDecision(db, sender, recipient) {
  if (!sender) return { action: 'reject', message: '5.7.1 Envelope sender required' };
  if (!recipient) return { action: 'continue' };
  try {
    // Every address the mail passes through, so neither enabling forwarding
    // nor sitting mid-chain sheds an existing opt-out.
    const { traversed } = await db.resolveRecipients(recipient);
    if (await db.isSuppressed(sender, [recipient, ...traversed])) {
      return { action: 'reject', message: suppressedMessage(sender) };
    }
    return { action: 'continue' };
  } catch (err) {
    return { action: 'tempfail', message: lookupFailedMessage(err) };
  }
}

/**
 * RCPT decision for outbound send limits (mail_send_limits_v): every
 * recipient counts, so a submission is limited by its envelope recipients,
 * not by message. `inFlight` is the recipients accepted for this sender but
 * not yet recorded — across all open transactions (see SendReservations).
 * Over a limit DEFERS with 4.7.1 — the rolling window frees capacity later.
 * A DB failure defers too (fail closed).
 *
 * @returns {Promise<{action: 'continue'|'tempfail', message?: string, accountId?: string}>}
 *   accountId (when the sender is a managed account) is what bodyEnd records.
 */
async function sendLimitDecision(db, sender, inFlight, now = new Date()) {
  let usage;
  try {
    usage = await db.getSendUsage(sender, {
      hourSince: new Date(now.getTime() - HOUR_MS),
      daySince: new Date(now.getTime() - DAY_MS),
    });
  } catch (err) {
    return { action: 'tempfail', message: `4.3.0 Send limit lookup unavailable (${err.code ?? 'db error'})` };
  }
  if (!usage) return { action: 'continue' };
  const windows = [
    ['Hourly', 'hour', usage.hourlyLimit, usage.lastHour],
    ['Daily', '24 hours', usage.dailyLimit, usage.lastDay],
  ];
  for (const [label, span, limit, sent] of windows) {
    if (limit !== null && sent + inFlight + 1 > limit) {
      return {
        action: 'tempfail',
        message: `4.7.1 ${label} sending limit reached (${limit} recipients per ${span}); try again later`,
      };
    }
  }
  return { action: 'continue', accountId: usage.accountId };
}

/**
 * Headers to add at end-of-message. Tokens identify (account, recipient), so
 * headers are only added when the message goes to exactly one address: the
 * caller passes the forwarding-resolved delivery list of a single submitted
 * recipient. Multi-recipient submissions (rare for app mail) get none.
 *
 * @returns {Promise<{name: string, value: string}[]>} empty when not applicable
 */
async function unsubscribeHeaders({ db, unsubscribe }, sender, deliveryRecipients) {
  const activeKey = (unsubscribe.keys ?? []).find((k) => k.active);
  if (!activeKey || !unsubscribe.baseUrl || deliveryRecipients.length !== 1) return [];
  const account = await db.getSender(sender);
  if (!account || !account.unsubscribeHeaders) return [];
  const [recipient] = deliveryRecipients;
  const token = createUnsubscribeToken({ accountId: account.accountId, recipient }, activeKey);
  return [
    { name: 'List-Unsubscribe', value: `<${unsubscribe.baseUrl}/u/${token}>` },
    { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
  ];
}

/** Header names the helper owns — client-supplied ones are forged and removed. */
function isUnsubscribeHeader(name) {
  return /^list-unsubscribe(-post)?$/i.test(String(name).trim());
}

module.exports = {
  DAY_MS,
  HOUR_MS,
  parseAddress,
  rcptDecision,
  sendLimitDecision,
  unsubscribeHeaders,
  isUnsubscribeHeader,
};
