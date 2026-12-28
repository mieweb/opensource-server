/**
 * Recipients accepted at RCPT but not yet recorded in mail_send_events,
 * per sender, across every open transaction in this milter process. Without
 * it, parallel SMTP connections would each read the same recorded usage and
 * together exceed a send limit. One process serves a mail host, so in-memory
 * state is shared by all its submissions.
 */

'use strict';

class SendReservations {
  constructor() {
    this.held = new Map();
  }

  /** Reserve one recipient synchronously — before any await — so concurrent
   * checks see each other. @returns {number} recipients held before this one */
  reserve(sender) {
    const held = this.held.get(sender) ?? 0;
    this.held.set(sender, held + 1);
    return held;
  }

  release(sender, count = 1) {
    const left = (this.held.get(sender) ?? 0) - count;
    if (left > 0) this.held.set(sender, left);
    else this.held.delete(sender);
  }
}

module.exports = { SendReservations };
