#!/usr/bin/env node
/**
 * opensource-mail-helper: a Postfix milter (issue #67, PR #495 review).
 *
 * Runs pre-queue on the submission ports (587/465), listening on a unix
 * socket inside the Postfix chroot. Ordered BEFORE OpenDKIM in
 * submission_milters so the DKIM signature covers the headers added here.
 *
 *  - RCPT: rejects recipients who one-click-unsubscribed from the
 *    authenticated sender (mail_suppressions_v) with a synchronous 5.7.1,
 *    checking every address on the recipient's forwarding chain; then defers
 *    (4.7.1) recipients over the account's hourly/daily send limit
 *    (mail_send_limits_v, counted in mail_send_events). DB outages DEFER
 *    (fail closed).
 *  - End of message: records the accepted recipients for send limits, strips
 *    client-forged List-Unsubscribe headers and, for
 *    single-recipient submissions, injects RFC 8058 one-click headers with
 *    an encrypted per-recipient token.
 *
 * Config: ./config.json (committed defaults) + ./config.local.json overlay
 * (written by the agent from the mail-host snapshot; gitignored). A
 * self-managed MTA can run this daemon too — it only needs the DB views and
 * the unsubscribe keys.
 */

'use strict';

const { Decision, MilterServer, SMFIF } = require('milter');
const { loadConfig } = require('./config');
const { Db } = require('./db');
const { SendReservations } = require('./reservations');
const {
  DAY_MS,
  HOUR_MS,
  parseAddress,
  rcptDecision,
  sendLimitDecision,
  unsubscribeHeaders,
  isUnsubscribeHeader,
} = require('./filter');

/**
 * Milter reply for a non-continue filter decision. One terminal response:
 * REPLYCODE carries both the verdict and the text (ctx.replyCode would send
 * a second response and desynchronize the session). Filter messages start
 * with their enhanced status code ("5.7.1 ...").
 */
function milterReply(decision) {
  const [enhanced, ...text] = decision.message.split(' ');
  return Decision.replyCode(decision.action === 'reject' ? '550' : '451', text.join(' '), enhanced);
}

function main() {
  const config = loadConfig();
  const db = new Db(config.db);

  const server = new MilterServer({
    socketPath: config.socket,
    // Group postfix (unit Group=) + 0660 lets the chrooted smtpd connect.
    chmod: 0o660,
    // We never need the body — decisions use only envelope and headers.
    collectBody: false,
    actions: SMFIF.ADDHDRS | SMFIF.CHGHDRS,
  });

  // Per-transaction state keyed on the milter context.
  const transactions = new WeakMap();
  const reservations = new SendReservations();
  const stateOf = (ctx) => {
    let state = transactions.get(ctx);
    if (!state) {
      state = { sender: '', recipients: [], forged: {} };
      transactions.set(ctx, state);
    }
    return state;
  };
  // Every way a transaction ends releases its send-limit reservations.
  const endTransaction = (ctx) => {
    const state = transactions.get(ctx);
    if (state) reservations.release(state.sender, state.recipients.length);
    transactions.delete(ctx);
  };

  server.on('mail', (from, ctx) => {
    endTransaction(ctx); // new transaction on the same connection
    stateOf(ctx).sender = parseAddress(from[0]);
    return Decision.continue();
  });

  server.on('rcpt', async (to, ctx) => {
    const state = stateOf(ctx);
    const address = parseAddress(to[0]);
    const decision = await rcptDecision(db, state.sender, address);
    if (decision.action !== 'continue') return milterReply(decision);
    const inFlight = reservations.reserve(state.sender);
    const limit = await sendLimitDecision(db, state.sender, inFlight);
    if (limit.action !== 'continue' || transactions.get(ctx) !== state) {
      // Deferred, or the transaction ended while we awaited the DB.
      reservations.release(state.sender);
      return limit.action !== 'continue' ? milterReply(limit) : Decision.continue();
    }
    state.accountId = limit.accountId;
    state.recipients.push(address);
    return Decision.continue();
  });

  server.on('headerLine', (name, _value, ctx) => {
    // Track client-supplied List-Unsubscribe headers (forgeries) by their
    // per-name occurrence index so they can be deleted at end of message.
    if (isUnsubscribeHeader(name)) {
      const state = stateOf(ctx);
      state.forged[name] = (state.forged[name] ?? 0) + 1;
    }
    return Decision.continue();
  });

  server.on('bodyEnd', async (_body, ctx) => {
    const state = stateOf(ctx);
    if (state.accountId && state.recipients.length > 0) {
      try {
        await db.recordSend(state.accountId, state.recipients.length, new Date());
      } catch (err) {
        console.error(`mail-helper: send accounting failed: ${err.message}`);
        endTransaction(ctx);
        return milterReply({ action: 'tempfail', message: '4.3.0 Send accounting unavailable; try again later' });
      }
    }
    try {
      for (const [name, count] of Object.entries(state.forged)) {
        for (let index = count; index >= 1; index--) {
          ctx.changeHeader(name, index, ''); // empty value deletes
        }
      }
      // The token targets the final forwarding destination of a single
      // submitted recipient; Postfix itself expands the forwards.
      const delivery = state.recipients.length === 1
        ? (await db.resolveRecipients(state.recipients[0])).delivery
        : state.recipients;
      for (const header of await unsubscribeHeaders({ db, unsubscribe: config.unsubscribe }, state.sender, delivery)) {
        ctx.addHeader(header.name, header.value);
      }
    } catch (err) {
      // Header injection is best-effort; suppression enforcement already
      // happened at RCPT. Never block delivery here.
      console.error(`mail-helper: header injection failed: ${err.message}`);
    } finally {
      // Released only after recordSend, so the recipients are always counted
      // by one or the other.
      endTransaction(ctx);
    }
    return Decision.accept();
  });

  server.on('abort', endTransaction);
  server.on('close', endTransaction);
  server.on('error', (error, ctx) => {
    console.error('mail-helper: milter error', ctx?.id, error);
  });

  // Send-limit windows look back at most 24 h; keep mail_send_events small.
  const prune = () => db.pruneSendEvents(new Date(Date.now() - DAY_MS))
    .catch((err) => console.error(`mail-helper: pruning send events failed: ${err.message}`));
  prune();
  setInterval(prune, HOUR_MS).unref();

  return server.listen().then(() => {
    console.log(`mail-helper: milter listening on ${config.socket}`);
  });
}

module.exports = { milterReply };

if (require.main === module) {
  main().catch((err) => {
    console.error(err.stack ?? String(err));
    process.exit(1);
  });
}
