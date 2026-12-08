/**
 * Filter decisions, kept free of milter/server plumbing so they are unit
 * testable. The milter runs pre-queue on the submission ports only, where
 * reject_sender_login_mismatch enforces envelope sender == SASL login, except
 * for the null reverse path, which is rejected explicitly below.
 */

'use strict';

const { createUnsubscribeToken } = require('./unsubscribe-token');

/** Envelope address normalization: strip <>, ESMTP params, case. */
function parseAddress(raw) {
  const first = String(raw ?? '').trim().split(/\s+/)[0] ?? '';
  const match = /<([^>]*)>/.exec(first);
  return (match ? match[1] : first).trim().toLowerCase();
}

const suppressedMessage = (sender) => `5.7.1 Recipient has unsubscribed from ${sender}`;
const lookupFailedMessage = (err) => `4.3.0 Suppression lookup unavailable (${err.code ?? 'db error'})`;

const identity = async (address) => address;

/**
 * RCPT decision: reject recipients who unsubscribed from this sender. A DB
 * failure DEFERS (fail closed) — delivering to someone who opted out would
 * break the synchronous suppression guarantee, so Postfix must retry.
 * `reverseSrs` maps a reply to our SRS address back to the original sender
 * (see srs.js) so that address is what gets checked.
 *
 * @returns {Promise<{action: 'continue'|'reject'|'tempfail', message?: string}>}
 */
async function rcptDecision(db, sender, recipient, reverseSrs = identity) {
  if (!sender) return { action: 'reject', message: '5.7.1 Envelope sender required' };
  if (!recipient) return { action: 'continue' };
  try {
    const address = await reverseSrs(recipient);
    // Every address the mail passes through, so neither enabling forwarding
    // nor sitting mid-chain sheds an existing opt-out.
    const { traversed } = await db.resolveRecipients(address);
    if (await db.isSuppressed(sender, [recipient, address, ...traversed])) {
      return { action: 'reject', message: suppressedMessage(sender) };
    }
    return { action: 'continue' };
  } catch (err) {
    return { action: 'tempfail', message: lookupFailedMessage(err) };
  }
}

/**
 * End-of-message: re-resolve the accepted recipients against the current
 * forwards, re-check suppressions, and return the exact delivery set. The
 * submission services disable Postfix's own alias expansion
 * (receive_override_options=no_address_mappings in master.cf) and the milter
 * replaces the envelope recipients with this set, so a forward changed after
 * RCPT cannot redirect the message to an address that was never checked.
 * SRS replies are reversed first, since Postfix no longer does it here.
 *
 * @returns {Promise<{action: 'continue'|'reject'|'tempfail', message?: string, delivery?: string[]}>}
 */
async function bindRecipients(db, sender, recipients, reverseSrs = identity) {
  try {
    const traversed = new Set(recipients);
    const delivery = new Set();
    const looped = [];
    for (const recipient of recipients) {
      const resolved = await db.resolveRecipients(await reverseSrs(recipient));
      for (const address of resolved.traversed) traversed.add(address);
      for (const address of resolved.delivery) delivery.add(address);
      if (resolved.delivery.length === 0) looped.push(recipient);
    }
    if (await db.isSuppressed(sender, [...traversed])) {
      return { action: 'reject', message: suppressedMessage(sender) };
    }
    // Per recipient: a loop must not be dropped silently just because
    // another recipient of the same message still resolves.
    if (looped.length > 0) {
      return { action: 'reject', message: `5.4.6 Forwarding loop for ${looped.join(', ')}` };
    }
    return { action: 'continue', delivery: [...delivery] };
  } catch (err) {
    return { action: 'tempfail', message: lookupFailedMessage(err) };
  }
}

/**
 * Headers to add at end-of-message. Tokens identify (account, recipient), so
 * headers are only added when the message is delivered to exactly one address
 * (the bound set from bindRecipients) — multi-recipient submissions (rare for
 * app mail) get none.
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

module.exports = { parseAddress, rcptDecision, bindRecipients, unsubscribeHeaders, isUnsubscribeHeader };
