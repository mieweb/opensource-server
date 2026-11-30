/**
 * Cross-device CLI authorization. The browser sees only a short user code;
 * the CLI keeps the independent device credential and redeems it over HTTPS.
 * No API key exists until the approved request is redeemed by that CLI.
 *
 * These bounded, expiring stores match the Manager's single-process model.
 * Restarting Manager expires pending logins rather than persisting secrets.
 */
const crypto = require('crypto');
const express = require('express');
const escapeHtml = require('escape-html');
const { LRUCache } = require('lru-cache');
const { isOidcEnabled } = require('../../../utils/oidc');
const { generateCsrfToken, asyncHandler, ok, ApiError, jsonErrorHandler } = require('../../../middlewares/api');
const apiKeys = require('../../../resources/apikeys/service');

const router = express.Router();
const TTL_MS = 5 * 60 * 1000;
const INITIAL_INTERVAL = 5;
const CODE_CHARS = 'BCDFGHJKLMNPQRSTVWXZ23456789';
const PRIVATE_CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const CLIENT_RE = /^[A-Za-z0-9._@-]{1,64}$/;
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const userCodes = new Map();
// Keep expired requests briefly so the CLI receives expired_token instead of
// an indistinguishable unknown-code error. All stores have a fixed maximum.
const requests = new LRUCache({
  max: 10_000,
  ttl: 2 * TTL_MS,
  ttlAutopurge: true,
  dispose: (entry, key) => {
    if (userCodes.get(entry.userCodeHash) === key) userCodes.delete(entry.userCodeHash);
  },
});
const forms = new LRUCache({ max: 10_000, ttl: TTL_MS, ttlAutopurge: true });
const limits = new LRUCache({ max: 10_000, ttl: 60_000, ttlAutopurge: true });

function rateLimit(req, res, kind, maximum) {
  const key = `${kind}:${req.ip}`;
  const now = Date.now();
  let bucket = limits.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + 60_000 };
    limits.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > maximum) {
    res.set('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
    throw new ApiError(429, 'rate_limited', 'Too many authorization attempts; try again later.');
  }
}

function noStore(_req, res, next) {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  next();
}

function cliOnly(req, _res, next) {
  // These handlers never read cookies. Reject browser-origin requests rather
  // than allowing a script to use the unauthenticated CLI capability routes.
  if (req.get('Origin')) return next(new ApiError(403, 'forbidden', 'Use the browser verification page to authorize CLI access.'));
  return next();
}

function normalizeUserCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.replace(/[\s-]/g, '').toUpperCase();
  return /^[BCDFGHJKLMNPQRSTVWXZ2-9]{8}$/.test(code) ? code : null;
}

function formatCode(code) {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function browserPage(res, status, title, body) {
  return res.status(status)
    .set('Cache-Control', 'no-store')
    .set('Referrer-Policy', 'no-referrer')
    .set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
    .set('X-Frame-Options', 'DENY')
    .type('html')
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>
body{font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1f2937;line-height:1.5}
h1{font-size:1.5rem}code{background:#f3f4f6;padding:.1rem .3rem;border-radius:.2rem;overflow-wrap:anywhere}
.verification-code{display:block;font-size:2rem;letter-spacing:.12em;text-align:center;padding:1rem;margin:1rem 0}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:1.5rem}button,input{font:inherit;padding:.6rem .8rem;border-radius:.375rem;border:1px solid #9ca3af}
button{cursor:pointer}button.primary{background:#2563eb;border-color:#2563eb;color:#fff}label{display:block;margin:1rem 0}input[type=checkbox]{margin-right:.5rem}
</style></head><body>${body}</body></html>`);
}

function browserError(res, message) {
  return browserPage(res, 400, 'CLI sign-in failed', `<h1>CLI sign-in failed</h1><p>${escapeHtml(message)}</p>
<p>Run <code>mieweb login</code> again to start over.</p>`);
}

function requestForDevice(value) {
  if (typeof value !== 'string' || !PRIVATE_CODE_RE.test(value)) {
    throw new ApiError(400, 'invalid_grant', 'Invalid or already used device credential; run mieweb login again.');
  }
  const key = hash(value);
  const entry = requests.get(key);
  if (!entry || entry.status === 'redeemed') {
    throw new ApiError(400, 'invalid_grant', 'Invalid or already used device credential; run mieweb login again.');
  }
  if (entry.expiresAt <= Date.now()) {
    throw new ApiError(400, 'expired_token', 'This authorization request expired; run mieweb login again.');
  }
  return { key, entry };
}

function requestForUser(value) {
  const code = normalizeUserCode(value);
  if (!code) return null;
  const key = userCodes.get(hash(code));
  const entry = key && requests.get(key);
  return entry && entry.expiresAt > Date.now() && entry.status === 'pending' ? { key, entry, code } : null;
}

async function revokeIssuedKey(entry) {
  if (!entry.apiKeyId) return;
  if (entry.revoking) return entry.revoking;
  const id = entry.apiKeyId;
  entry.revoking = apiKeys.deleteKey(entry.user, id).catch((err) => {
    // A concurrent/manual deletion has already achieved cancellation.
    if (err.status !== 404) throw err;
  }).then(() => {
    if (entry.apiKeyId === id) delete entry.apiKeyId;
  }).finally(() => {
    delete entry.revoking;
  });
  return entry.revoking;
}

// JSON start shares its URL with the HTML consent POST. Form submissions must
// continue into the ordinary browser router, after session and CSRF middleware.
const startRoute = [
  (req, _res, next) => req.is('application/json') ? next() : next('route'),
  noStore,
  cliOnly,
  express.json({ limit: '4kb' }),
  asyncHandler(async (req, res) => {
    rateLimit(req, res, 'start', 10);
    const client = req.body?.client;
    if (client !== undefined && (typeof client !== 'string' || !CLIENT_RE.test(client))) {
      throw new ApiError(400, 'invalid_request', 'Invalid client label.');
    }
    let userCode;
    do {
      userCode = Array.from({ length: 8 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
    } while (userCodes.has(hash(userCode)));
    const deviceCode = crypto.randomBytes(32).toString('base64url');
    const deviceHash = hash(deviceCode);
    const userCodeHash = hash(userCode);
    const now = Date.now();
    const verification = new URL(req.originalUrl.split('?')[0], `${req.protocol}://${req.get('host')}`);
    requests.set(deviceHash, {
      userCodeHash,
      userCode: formatCode(userCode),
      client: client || 'mieweb-cli',
      expiresAt: now + TTL_MS,
      interval: INITIAL_INTERVAL,
      nextPollAt: now + INITIAL_INTERVAL * 1000,
      status: 'pending',
    });
    userCodes.set(userCodeHash, deviceHash);
    const verificationUri = verification.href;
    verification.searchParams.set('user_code', formatCode(userCode));
    return ok(res, {
      device_code: deviceCode,
      user_code: formatCode(userCode),
      verification_uri: verificationUri,
      verification_uri_complete: verification.href,
      expires_in: TTL_MS / 1000,
      interval: INITIAL_INTERVAL,
    });
  }),
  jsonErrorHandler,
];

const tokenRoute = [noStore, cliOnly, express.json({ limit: '4kb' }), asyncHandler(async (req, res) => {
  rateLimit(req, res, 'token', 60);
  const { entry } = requestForDevice(req.body?.device_code);
  if (entry.status === 'denied') throw new ApiError(400, 'access_denied', 'The authorization request was denied or cancelled.');
  if (entry.status === 'redeeming') throw new ApiError(400, 'invalid_grant', 'This authorization request is already being redeemed.');
  const now = Date.now();
  if (now < entry.nextPollAt) {
    entry.interval += 5;
    entry.nextPollAt = now + entry.interval * 1000;
    res.set('Retry-After', String(entry.interval));
    throw new ApiError(400, 'slow_down', 'Polling too frequently; increase the polling interval by five seconds.');
  }
  entry.nextPollAt = now + entry.interval * 1000;
  if (entry.status === 'pending') throw new ApiError(400, 'authorization_pending', 'Waiting for browser approval.');
  // Claim synchronously, before any DB await: simultaneous redemption cannot
  // mint multiple keys. A failed redemption must start a fresh authorization.
  entry.status = 'redeeming';
  const description = `${entry.client} (CLI login ${new Date().toISOString().slice(0, 10)})`;
  try {
    const issued = await apiKeys.createKey(entry.user, { description });
    // Retain only the id so a CLI whose response was interrupted can cancel
    // and revoke this key. The plaintext credential is never retained here.
    entry.apiKeyId = issued.key.id;
    if (entry.status === 'denied' || req.aborted || res.destroyed) {
      entry.status = 'denied';
      await revokeIssuedKey(entry);
      throw new ApiError(400, 'access_denied', 'The authorization request was cancelled.');
    }
    entry.status = 'redeemed';
    return ok(res, { key: issued.plainKey, id: issued.key.id, user: entry.user });
  } catch (err) {
    if (entry.status !== 'denied') entry.status = 'redeemed';
    throw err;
  }
}), jsonErrorHandler];

const cancelRoute = [noStore, cliOnly, express.json({ limit: '4kb' }), asyncHandler(async (req, res) => {
  rateLimit(req, res, 'cancel', 60);
  const value = req.body?.device_code;
  if (typeof value !== 'string' || !PRIVATE_CODE_RE.test(value)) {
    throw new ApiError(400, 'invalid_grant', 'Invalid device credential.');
  }
  const entry = requests.get(hash(value));
  if (entry) {
    entry.status = 'denied';
    await revokeIssuedKey(entry);
  }
  return ok(res, { cancelled: true });
}), jsonErrorHandler];

router.use(noStore);

router.get('/device', asyncHandler(async (req, res) => {
  rateLimit(req, res, 'lookup', 30);
  const input = req.query.user_code;
  const code = input === undefined ? null : normalizeUserCode(input);
  if (input !== undefined && !code) return browserError(res, 'Invalid verification code.');
  const self = new URL(`${req.baseUrl}/device`, 'http://relative.invalid');
  if (code) self.searchParams.set('user_code', formatCode(code));
  if (!req.session?.user) {
    const prefix = req.baseUrl.replace(/\/api\/v1\/auth\/cli$/, '');
    const target = isOidcEnabled() ? `${prefix}/api/v1/auth/oidc/login` : `${prefix}/login`;
    return res.redirect(302, `${target}?redirect=${encodeURIComponent(self.pathname + self.search)}`);
  }
  if (!code) {
    return browserPage(res, 200, 'Enter CLI verification code', `<h1>Authorize command-line access</h1>
<p>Enter the verification code displayed by <code>mieweb login</code> in your terminal.</p>
<form method="get" action="${escapeHtml(`${req.baseUrl}/device`)}">
<label>Verification code <input name="user_code" required autocomplete="off" spellcheck="false" maxlength="16" placeholder="XXXX-XXXX"></label>
<button type="submit">Continue</button></form>`);
  }
  const pending = requestForUser(code);
  if (!pending) return browserError(res, 'This verification code is invalid, expired, or already used.');
  const nonce = crypto.randomBytes(32).toString('base64url');
  forms.set(hash(nonce), { requestKey: pending.key, sessionId: req.sessionID, user: req.session.user });
  const csrf = generateCsrfToken(req);
  const origin = `${req.protocol}://${req.get('host')}`;
  return browserPage(res, 200, 'Compare your CLI verification code', `<h1>Compare your verification code</h1>
<p>Manager: <code>${escapeHtml(origin)}</code></p>
<p>Signed in as <strong>${escapeHtml(req.session.user)}</strong>.</p>
<p>The client <code>${escapeHtml(pending.entry.client)}</code> is requesting an API key for your account. This client label is supplied by the requesting program.</p>
<code class="verification-code">${escapeHtml(pending.entry.userCode)}</code>
<p>Compare this code with the one displayed in the terminal where you ran <code>mieweb login</code>.</p>
<p>Reject this request if the codes differ or you did not start this login. Check that your browser is on your trusted Manager address.</p>
<form method="post" action="${escapeHtml(`${req.baseUrl}/device`)}">
<input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="user_code" value="${escapeHtml(pending.entry.userCode)}">
<input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
<label><input type="checkbox" name="confirm" value="yes" required>This code matches the code in my terminal.</label>
<div class="actions"><button class="primary" type="submit" name="decision" value="approve">Authorize</button>
<button type="submit" name="decision" value="deny" formnovalidate>Reject request</button></div></form>`);
}));

router.post('/device', asyncHandler(async (req, res) => {
  rateLimit(req, res, 'lookup', 30);
  if (!req.session?.user || (req.get('Authorization') || '').startsWith('Bearer ')) {
    return browserPage(res, 401, 'Not signed in', '<h1>Not signed in</h1><p>Sign in and open your verification link again.</p>');
  }
  const { user_code: code, nonce, confirm, decision } = req.body || {};
  const pending = requestForUser(code);
  const form = typeof nonce === 'string' && PRIVATE_CODE_RE.test(nonce) ? forms.get(hash(nonce)) : null;
  if (!pending || !form || form.requestKey !== pending.key || form.sessionId !== req.sessionID || form.user !== req.session.user) {
    return browserError(res, 'This confirmation is invalid, expired, or already used. Open the verification link again.');
  }
  if (decision !== 'approve' && decision !== 'deny') return browserError(res, 'Choose Authorize or Reject request.');
  if (decision === 'approve' && confirm !== 'yes') return browserError(res, 'Compare the codes and confirm that they match before authorizing.');
  // Consume the form and transition without awaiting; replays and parallel
  // submissions cannot authorize a different account or reverse a rejection.
  forms.delete(hash(nonce));
  pending.entry.status = decision === 'approve' ? 'approved' : 'denied';
  if (decision === 'approve') pending.entry.user = req.session.user;
  return browserPage(res, 200, decision === 'approve' ? 'CLI access approved' : 'CLI access rejected',
    `<h1>${decision === 'approve' ? 'CLI access approved' : 'CLI access rejected'}</h1><p>You can close this tab and return to your terminal.</p>`);
}));

module.exports = { router, startRoute, tokenRoute, cancelRoute };
