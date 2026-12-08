#!/usr/bin/env node
/**
 * opensource-mail-helper: a Postfix milter (issue #67, PR #495 review).
 *
 * Runs pre-queue on the submission ports (587/465), listening on a unix
 * socket inside the Postfix chroot. Ordered BEFORE OpenDKIM in
 * submission_milters so the DKIM signature covers the headers added here.
 *
 *  - RCPT: rejects recipients who one-click-unsubscribed from the
 *    authenticated sender (mail_suppressions_v) with a synchronous 5.7.1;
 *    DB outages DEFER (fail closed).
 *  - End of message: re-resolves forwards, re-checks suppressions and
 *    replaces the envelope recipients with the checked delivery set (the
 *    submission services disable Postfix's own alias expansion), strips
 *    client-forged List-Unsubscribe headers and, for single-recipient
 *    deliveries, injects RFC 8058 one-click headers with an encrypted
 *    per-recipient token.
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
const { parseAddress, rcptDecision, bindRecipients, unsubscribeHeaders, isUnsubscribeHeader } = require('./filter');
const { createSrsReverser } = require('./srs');

function main() {
  const config = loadConfig();
  const db = new Db(config.db);
  const reverseSrs = createSrsReverser(config.srs);

  const server = new MilterServer({
    socketPath: config.socket,
    // Group postfix (unit Group=) + 0660 lets the chrooted smtpd connect.
    chmod: 0o660,
    // We never need the body — decisions use only envelope and headers.
    collectBody: false,
    actions: SMFIF.ADDHDRS | SMFIF.CHGHDRS | SMFIF.ADDRCPT | SMFIF.DELRCPT,
  });

  // Per-transaction state keyed on the milter context.
  const transactions = new WeakMap();
  const stateOf = (ctx) => {
    let state = transactions.get(ctx);
    if (!state) {
      state = { sender: '', recipients: [], forged: {} };
      transactions.set(ctx, state);
    }
    return state;
  };

  // Filter messages start with their enhanced status code ("5.7.1 ...");
  // the library takes it as a separate argument.
  const reply = (ctx, code, message) => {
    const [enhanced, ...text] = message.split(' ');
    ctx.replyCode(code, text.join(' '), enhanced);
  };

  server.on('mail', (from, ctx) => {
    transactions.delete(ctx); // new transaction on the same connection
    stateOf(ctx).sender = parseAddress(from[0]);
    return Decision.continue();
  });

  server.on('rcpt', async (to, ctx) => {
    const state = stateOf(ctx);
    const address = parseAddress(to[0]);
    const decision = await rcptDecision(db, state.sender, address, reverseSrs);
    if (decision.action === 'reject') {
      reply(ctx, '550', decision.message);
      return Decision.reject();
    }
    if (decision.action === 'tempfail') {
      reply(ctx, '451', decision.message);
      return Decision.tempfail();
    }
    // Keep the raw RCPT argument: deleteRecipient must match it.
    state.recipients.push({ address, raw: to[0] });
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
    try {
      // Fail closed: delivery must be bound to addresses that passed the check.
      const bound = await bindRecipients(db, state.sender, state.recipients.map((r) => r.address), reverseSrs);
      if (bound.action === 'reject') {
        reply(ctx, '550', bound.message);
        return Decision.reject();
      }
      if (bound.action === 'tempfail') {
        reply(ctx, '451', bound.message);
        return Decision.tempfail();
      }
      const delivery = new Set(bound.delivery);
      const submitted = new Set(state.recipients.map((r) => r.address));
      for (const recipient of state.recipients) {
        if (!delivery.has(recipient.address)) ctx.deleteRecipient(recipient.raw);
      }
      for (const address of delivery) {
        // The milter library has no ADDRCPT_PAR, so forwarding targets get
        // Postfix's default DSN handling (failure notices) rather than the
        // client's NOTIFY/ORCPT; directly addressed recipients keep theirs.
        if (!submitted.has(address)) ctx.addRecipient(`<${address}>`);
      }

      try {
        for (const [name, count] of Object.entries(state.forged)) {
          for (let index = count; index >= 1; index--) {
            ctx.changeHeader(name, index, ''); // empty value deletes
          }
        }
        for (const header of await unsubscribeHeaders({ db, unsubscribe: config.unsubscribe }, state.sender, bound.delivery)) {
          ctx.addHeader(header.name, header.value);
        }
      } catch (err) {
        // Header injection is best-effort; suppression enforcement and
        // recipient binding already happened. Never block delivery here.
        console.error(`mail-helper: header injection failed: ${err.message}`);
      }
      return Decision.accept();
    } finally {
      transactions.delete(ctx);
    }
  });

  server.on('abort', (ctx) => transactions.delete(ctx));
  server.on('close', (ctx) => transactions.delete(ctx));
  server.on('error', (error, ctx) => {
    console.error('mail-helper: milter error', ctx?.id, error);
  });

  return server.listen().then(() => {
    console.log(`mail-helper: milter listening on ${config.socket}`);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.stack ?? String(err));
    process.exit(1);
  });
}
