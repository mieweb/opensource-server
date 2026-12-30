/**
 * HTTP glue around oidc-provider. The provider answers the protocol endpoints
 * itself (/oauth/authorize, /token, /revoke, discovery, metadata documents);
 * this controller adds what's specific to the manager:
 *
 *   - a missing scope defaulted, and scopes we don't grant refused (policy.js);
 *   - hashed client secrets at /oauth/token and /oauth/revoke (owned clients);
 *   - the interaction (sign-in check + consent page) at /oauth/interaction,
 *     which ties the provider to the manager's own session;
 *   - discovery at the origin root, where MCP clients look for it;
 *   - RFC 9728 protected resource metadata.
 *
 * Non-provider errors use the RFC 6749 wire format (oauthErrorHandler).
 */

const svc = require('./service');
const { asyncHandler, generateCsrfToken } = require('../../middlewares/api');
const { requestOrigin } = require('../../utils/request-origin');
const { sendPage } = require('./views');
const { loginRedirectUrl } = require('../../utils/login-redirect');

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
   * client_credentials: scope as on /authorize. None gets the default (else
   * the token would have no scope); any scope we don't grant is refused.
   */
  function defaultScope(req, res, next) {
    if (req.body?.grant_type !== 'client_credentials') return next();
    const problem = svc.policy.unsupportedScopeProblem(req.body.scope);
    if (problem) return next(svc.policy.oauthError('invalid_scope', problem));
    req.body.scope = svc.policy.scopeOrDefault(req.body.scope);
    return next();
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
    // The provider remembers who signed in last (its own session). When the
    // manager session now belongs to someone else, drop the provider's and
    // start over, rather than let it show its own "log out first" page.
    if (d.session?.accountId && d.session.accountId !== req.session.user) {
      const stale = await p.Session.findByUid(d.session.uid);
      if (stale) await stale.destroy();
      return res.redirect(302, `/oauth/authorize?${toSearchParams(d.params)}`);
    }
    // The provider's sign-in step is answered by the manager session.
    if (d.prompt.name === 'login') {
      return p.interactionFinished(req, res, { login: { accountId: req.session.user } }, { mergeWithLastSubmission: false });
    }

    return sendPage(res, 200, 'consent', {
      title: 'Authorize application',
      host: new URL(requestOrigin(req)).host,
      client: await svc.describeClient(p, d.params.client_id),
      scopes: svc.describeScopes(d.params.scope),
      redirect: svc.describeRedirect(d.params.redirect_uri),
      uid: d.uid,
      csrfToken: generateCsrfToken(req),
    }, formActionSource(d.params.redirect_uri));
  });

  // csrfGuard (app level) has validated `_csrf` for this session request.
  const interactionPost = asyncHandler(async (req, res) => {
    const bearerOnly = (req.get('Authorization') || '').startsWith('Bearer ');
    if (!req.session?.user || bearerOnly) {
      return sendPage(res, 401, 'not-signed-in', { title: 'Not signed in' });
    }
    const d = await details(req, res);
    if (!d || d.result || d.prompt.name !== 'consent') return expired(res);
    if (d.session?.accountId && d.session.accountId !== req.session.user) {
      return errorPage(res, 'invalid_request', 'You signed in as a different user meanwhile. Return to the application and try again.');
    }

    const p = providerFor(req);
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
    defaultScope,
    interactionGet,
    interactionPost,
    rateLimited,
    oauthErrorHandler,
  };
}

module.exports = { createController };
