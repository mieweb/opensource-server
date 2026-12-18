# Email Accounts

Send mail over authenticated SMTP and read replies over IMAP from any app in the environment — no external mail provider needed. Manage accounts under **Email** in the sidebar.

## Creating an Account

1. **Email → New email account**, pick a domain (only domains an admin has [enabled for mail](../admins/core-concepts/external-domains.md#mail) appear) and a local part, e.g. `my-app@example.com`.
2. Copy the generated password — it is shown **once**. Use **Rotate password** to get a new one at any time (the old one stops working immediately).

Role addresses (`postmaster`, `abuse`, `noreply`, `admin`, …) are reserved for administrators.

## Client Settings

| | |
|---|---|
| Username | the full address (e.g. `my-app@example.com`) |
| SMTP | port `587` (STARTTLS) or `465` (implicit TLS) — authentication required, TLS always |
| IMAP | port `993` (TLS) or `143` |

```bash
# Quick smoke test
curl --ssl-reqd --url smtp://example.com:587 \
  --user 'my-app@example.com:<password>' \
  --mail-from my-app@example.com --mail-rcpt you@example.net \
  --upload-file message.eml
```

Mail is DKIM-signed automatically. You can only send from your own address — the envelope sender must match your login.

## Send Limits

Each account has a cap on **recipients** per rolling hour and per rolling 24 hours — a message to 3 people counts as 3. Accounts you create start at **10 per hour and 100 per day**; accounts an admin creates are unlimited. The **Send limit** column shows the current values.

Over a limit, the extra recipients are deferred at submission with `451 4.7.1 … sending limit reached`; your app should retry later. Recipients already accepted in the same message are still delivered.

To change a limit, open **Send limits** on the account:

- **Raising** files a request that an admin approves or denies on the Resource Requests page. Track it under **My Requests**; the new limit applies as soon as it is approved.
- **Lowering** applies immediately.

```bash
# Same request over the API — any of sendLimitHourly, sendLimitDaily,
# unsubscribeHeaders (see below), with an optional comment
curl -X POST https://manager.example.com/api/v1/mail-accounts/<id>/requests \
  -H "Authorization: Bearer <api key>" -H 'Content-Type: application/json' \
  -d '{"sendLimitHourly": 50, "sendLimitDaily": 500, "comment": "weekly newsletter"}'
```

## Unsubscribe Headers and Suppressions

Outbound mail gets RFC 8058 `List-Unsubscribe` headers by default, so recipients can one-click unsubscribe (Gmail and others surface this as an "Unsubscribe" button). Per account:

- **Unsubscribe headers** toggle — turning the headers off (meant for purely transactional accounts) files a request an admin approves or denies, like raising a send limit; the headers stay on until it is approved. Turning them back on is immediate.
- **Suppressions** — recipients who unsubscribed. Further mail from this account to them is rejected synchronously at submission (`5.7.1`), so your app sees the error instead of silently dropped mail. Only admins can remove a suppression.

## Forwarding

**Forwarding** on an account sends a copy of its inbound mail to up to 5 other addresses (any domain).

- **Keep a copy in this mailbox** (default on) — turn off to forward only; nothing is stored in the account.
- Forwarding works only while the domain can receive mail (MX verified).
- Forwards are cleared when an admin transfers the account to another owner.

## Limits

- Sending works only while the domain can send (admin-controlled, DNS-verified). If the domain is disabled, SMTP login is refused but IMAP stays readable.
- Outbound recipients are capped per hour and per day — see [Send Limits](#send-limits).
- Mailboxes have a storage quota (1 GB by default, shown in the list; only admins change it); delivery to a full mailbox is rejected at RCPT.
- Disabled or deleted accounts stop authenticating immediately. A deleted account's mailbox is kept for 30 days.
