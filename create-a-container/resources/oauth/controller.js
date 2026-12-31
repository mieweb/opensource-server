/**
 * HTTP glue around oidc-provider. The provider answers the protocol endpoints
 * itself (/oauth/authorize, /token, /revoke, discovery, metadata documents);
 * this controller adds what's specific to the manager:
 *
 *   - a missing scope defaulted, and scopes we don't grant refused (policy.js);
 *   - hashed client secrets at /oauth/token and /oauth/revoke (owned clients);
 *   - the device flow (RFC 8628: `mieweb login`, third-party CLIs): a
 *     verification link with the code filled in is ignored (the user types
 *     the code), and polls faster than the interval get `slow_down`;
 *   - the interaction (sign-in check + consent page) at /oauth/interaction,
 *     which ties the provider to the manager's own session;
 *   - discovery at the origin root, where MCP clients look for it;
 *   - RFC 9728 protected resource metadata.
 *
 * Non-provider errors use the RFC 6749 wire format (oauthErrorHandler).
 */

const { LRUCache } = require('lru-cache');
const svc = require('./service');
const { sha256 } = require('./service/hash');
const { asyncHandler, generateCsrfToken } = require('../../middlewares/api');
const { requestOrigin } = require('../../utils/request-origin');
const { sendPage } = require('./views');
const { loginRedirectUrl } = require('../../utils/login-redirect');

const {
  DEVICE_CODE_GRANT, DEVICE_CODE_TTL_SEC, DEVICE_POLL_INTERVAL_SEC, oauthError,
} = svc.policy;
/** Timer and network jitter a client polling at exactly the interval may show. */
const POLL_SLACK_MS = 500;

function noStore(res) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
}

function errorPage(res, code, message) {
  return sendPage(res, 400, 'error', { title: 'Authorization failed', code, message });
}

/** URLSearchParams from interaction params (arrays become repeated keys). */
function toSearchParams(params) {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    for (const item of Array.isArray(v) ? v : [v]) if (item !== undefined) out.append(k, item);
  }
  return out;
}

/** CSP `form-action` source allowing the consent POST's redirect chain to reach the client. */
function formActionSource(uri) {
  const u = new URL(uri);
  return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : u.protocol;
}

/**
 * @param {(origin: string) => import('oidc-provider').Provider} getProvider
 */
function createController(getProvider) {
  const handlers = new WeakMap();
  const providerFor = (req) => getProvider(requestOrigin(req));

  /** Hand the request to the origin's provider. */
  function provider(req, res) {
    const p = providerFor(req);
    let handle = handlers.get(p);
    if (!handle) {
      handle = p.callback();
      handlers.set(p, handle);
    }
    return handle(req, res);
  }

  // --- discovery ---------------------------------------------------------------------------
  function protectedResource(resourcePath) {
    return (req, res) => {
      res.set('Access-Control-Allow-Origin', '*');
      return res.json(svc.protectedResourceMetadata(requestOrigin(req), resourcePath));
    };
  }

  /**
   * The issuer is the bare origin, so clients fetch
   * <origin>/.well-known/oauth-authorization-server. The provider is mounted
   * at /oauth and derives its endpoint URLs from the mount path, which it
   * reads from originalUrl: present the request as if it arrived there.
   */
  function rootDiscovery(req, res) {
    const path = req.path === '/' ? req.baseUrl : `${req.baseUrl}${req.path}`;
    req.url = path;
    req.originalUrl = `/oauth${path}`;
    return provider(req, res);
  }

  // --- token -------------------------------------------------------------------------------
  /** Housekeeping rides on token requests (service/sweep.js). */
  function sweepSometimes(req, res, next) {
    svc.maybeSweep();
    return next();
  }

  /** Owned clients' secrets are stored hashed (service/client-auth.js). */
  function hashClientSecret(req, res, next) {
    const { authorization, body } = svc.normalizeClientAuth({
      authorization: req.headers.authorization,
      body: req.body || {},
    });
    if (authorization) req.headers.authorization = authorization;
    else delete req.headers.authorization;
    req.body = body;
    return next();
  }

  /**
   * /oauth/authorize: a request without `scope` gets the default
   * (policy.scopeOrDefault). Unsupported scopes are refused later, in the
   * interaction, where the error can go to the validated redirect URI. GET
   * carries the scope in the query; the provider takes its mount path from
   * originalUrl, so that's rewritten too.
   */
  function normalizeScope(req, res, next) {
    if (req.method === 'GET') {
      const url = new URL(req.url, 'http://relative.invalid');
      url.searchParams.set('scope', svc.policy.scopeOrDefault(url.searchParams.get('scope')));
      req.url = `${url.pathname}${url.search}`;
      req.originalUrl = `${req.baseUrl}${req.url}`;
    } else if (req.body && typeof req.body === 'object') {
      req.body.scope = svc.policy.scopeOrDefault(req.body.scope);
    }
    return next();
  }

  /**
   * /oauth/device/auth, and client_credentials at /oauth/token: scope as on
   * /authorize, but refused right here (there's no redirect to send an error
   * to). None gets the default (else the token would have no scope); any
   * scope we don't grant is refused.
   */
  function checkScope(req, res, next) {
    if (req.path === '/token' && req.body?.grant_type !== 'client_credentials') return next();
    const problem = svc.policy.unsupportedScopeProblem(req.body.scope);
    if (problem) return next(svc.policy.oauthError('invalid_scope', problem));
    req.body.scope = svc.policy.scopeOrDefault(req.body.scope);
    return next();
  }

  // --- device flow (RFC 8628) --------------------------------------------------------------
  /**
   * GET /oauth/device?user_code=...: drop the code. Like `gh`, the user types
   * the code shown by the app on their device; a link that fills it in would
   * let a phishing message skip that step.
   */
  function ignorePrefilledCode(req, res, next) {
    if (req.method === 'GET' && req.query.user_code !== undefined) return res.redirect(303, `${req.baseUrl}/device`);
    return next();
  }

  // RFC 8628 §3.5: a client polling faster than the interval gets slow_down,
  // and its interval grows by 5 s for the rest of the authorization. Keyed by
  // a hash of the device code; in memory, like the rate limits.
  const polls = new LRUCache({ max: 10_000, ttl: DEVICE_CODE_TTL_SEC * 1000 });
  function deviceSlowDown(req, res, next) {
    const code = req.body?.device_code;
    if (req.body?.grant_type !== DEVICE_CODE_GRANT || typeof code !== 'string' || !code) return next();
    const key = sha256(code);
    const now = Date.now();
    const last = polls.get(key);
    if (last && now < last.next - POLL_SLACK_MS) {
      const interval = last.interval + 5;
      polls.set(key, { interval, next: now + interval * 1000 });
      return next(oauthError('slow_down', `Polling too fast; wait ${interval} seconds between requests`));
    }
    const interval = last?.interval ?? DEVICE_POLL_INTERVAL_SEC;
    polls.set(key, { interval, next: now + interval * 1000 });
    return next();
  }

  /** The pending device authorization of an interaction, if it is one. */
  function deviceCodeOf(p, d) {
    return d.deviceCode ? p.DeviceCode.find(d.deviceCode, { ignoreExpiration: true, ignoreSessionBinding: true }) : null;
  }

  /** Fail a device authorization so the polling app stops with access_denied. */
  async function denyDevice(p, d, description) {
    const code = await deviceCodeOf(p, d);
    if (!code || code.accountId || code.error) return;
    Object.assign(code, { error: 'access_denied', errorDescription: description });
    await code.save();
  }

  /**
   * The provider remembers who signed in last (its own session); the manager
   * session now belongs to someone else. An authorization request starts
   * over; a device authorization can't be restarted from the browser, so it's
   * failed and the user starts the sign-in again on the device.
   */
  async function switchedUser(req, res, p, d) {
    const stale = await p.Session.findByUid(d.session.uid);
    if (d.deviceCode) {
      await denyDevice(p, d, 'The browser was signed in as a different user; start the sign-in again');
      if (stale) await stale.destroy();
      return errorPage(res, 'access_denied', `This browser was still signed in to the authorization server as a different user. Start the sign-in again on your device to sign in as ${req.session.user}.`);
    }
    if (stale) await stale.destroy();
    return res.redirect(302, `/oauth/authorize?${toSearchParams(d.params)}`);
  }

  // --- interaction (browser) ---------------------------------------------------------------
  async function details(req, res) {
    try {
      return await providerFor(req).interactionDetails(req, res);
    } catch {
      return null;
    }
  }

  function expired(res) {
    return errorPage(res, 'invalid_request', 'This authorization request was already completed or has expired.');
  }

  const interactionGet = asyncHandler(async (req, res) => {
    const d = await details(req, res);
    if (!d) return expired(res);
    // Already answered (a repeated GET, e.g. the SPA navigating twice after
    // sign-in): carry on to where the provider resumes.
    if (d.result) return res.redirect(303, d.returnTo);
    // Fail closed on scopes we don't grant, before sign-in or consent. The
    // provider sends invalid_scope to the client's validated redirect URI,
    // with state and iss.
    const scopeProblem = svc.policy.unsupportedScopeProblem(d.params.scope);
    if (scopeProblem) {
      return providerFor(req).interactionFinished(req, res,
        { error: 'invalid_scope', error_description: scopeProblem }, { mergeWithLastSubmission: false });
    }
    if (!req.session?.user) return res.redirect(302, loginRedirectUrl(req.originalUrl));

    const p = providerFor(req);
    if (d.session?.accountId && d.session.accountId !== req.session.user) return switchedUser(req, res, p, d);
    // The provider's sign-in step is answered by the manager session.
    if (d.prompt.name === 'login') {
      return p.interactionFinished(req, res, { login: { accountId: req.session.user } }, { mergeWithLastSubmission: false });
    }

    // A device authorization has no redirect: the app on the device polls.
    const deviceCode = await deviceCodeOf(p, d);
    return sendPage(res, 200, 'consent', {
      title: 'Authorize application',
      host: new URL(requestOrigin(req)).host,
      client: await svc.describeClient(p, d.params.client_id),
      scopes: svc.describeScopes(d.params.scope),
      device: deviceCode ? { ip: deviceCode.deviceInfo?.ip } : null,
      redirect: deviceCode ? null : svc.describeRedirect(d.params.redirect_uri),
      uid: d.uid,
      csrfToken: generateCsrfToken(req),
    }, deviceCode ? undefined : formActionSource(d.params.redirect_uri));
  });

  // csrfGuard (app level) has validated `_csrf` for this session request.
  const interactionPost = asyncHandler(async (req, res) => {
    const bearerOnly = (req.get('Authorization') || '').startsWith('Bearer ');
    if (!req.session?.user || bearerOnly) {
      return sendPage(res, 401, 'not-signed-in', { title: 'Not signed in' });
    }
    const d = await details(req, res);
    if (!d || d.result || d.prompt.name !== 'consent') return expired(res);
    const p = providerFor(req);
    if (d.session?.accountId && d.session.accountId !== req.session.user) {
      if (d.deviceCode) return switchedUser(req, res, p, d);
      return errorPage(res, 'invalid_request', 'You signed in as a different user meanwhile. Return to the application and try again.');
    }

    const result = req.body?.decision === 'approve'
      ? { login: { accountId: req.session.user }, consent: { grantId: await svc.approve(p, d, req.session.user) } }
      : { error: 'access_denied', error_description: 'The user denied the request' };
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    return p.interactionFinished(req, res, result, { mergeWithLastSubmission: false });
  });

  // --- errors --------------------------------------------------------------------------------
  function rateLimited(req, res) {
    return res.status(429).json({ error: 'temporarily_unavailable', error_description: 'Too many requests; retry later' });
  }

  /** RFC 6749 §5.2 error responses for the checks that run before the provider. */
  // eslint-disable-next-line no-unused-vars
  function oauthErrorHandler(err, req, res, _next) {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'invalid_request', error_description: 'Malformed request body' });
    }
    if (err && Number.isInteger(err.status) && err.status < 500) {
      noStore(res);
      return res.status(err.status).json({ error: err.code || 'invalid_request', error_description: err.message });
    }
    console.error('[oauth] Unhandled error:', err);
    return res.status(500).json({ error: 'server_error', error_description: 'Internal server error' });
  }

  return {
    provider,
    protectedResource,
    rootDiscovery,
    sweepSometimes,
    hashClientSecret,
    normalizeScope,
    checkScope,
    ignorePrefilledCode,
    deviceSlowDown,
    interactionGet,
    interactionPost,
    rateLimited,
    oauthErrorHandler,
  };
}

module.exports = { createController };
