/**
 * Express app construction, separated from process startup (server.js) so
 * tests can exercise the real app via supertest without binding a port or
 * bootstrapping DB-backed session secrets.
 *
 * Everything HTTP-visible belongs here; server.js only fetches secrets and
 * calls listen().
 */

require('dotenv').config();

const express = require('express');
const session = require('express-session');
const morgan = require('morgan');
const fs = require('fs');
const SequelizeStore = require('express-session-sequelize')(session.Store);
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');
const { sequelize } = require('./models');

/**
 * @param {object} options
 * @param {string|string[]} options.sessionSecrets - express-session secret(s); required.
 * @param {boolean} [options.accessLog=true]  - morgan; disable in tests for quiet output.
 * @param {string}  [options.mcpServerUrl]    - origin of the MCP server to reverse-proxy
 *                                              at /mcp (default: $MCP_SERVER_URL). Unset
 *                                              disables the proxy.
 */
function buildApp({
  sessionSecrets,
  accessLog = true,
  mcpServerUrl = process.env.MCP_SERVER_URL,
} = {}) {
  if (!sessionSecrets || sessionSecrets.length === 0) {
    throw new Error('buildApp: sessionSecrets is required');
  }

  const app = express();

  app.set('trust proxy', 1);
  // Parse query strings with qs so bracket notation (e.g. `user[0]=alice`)
  // yields real arrays. Express 5 defaults to the 'simple' parser.
  app.set('query parser', 'extended');

  // setup middleware
  if (accessLog) {
    const accessLogStream = process.env.ACCESS_LOG
      ? fs.createWriteStream(process.env.ACCESS_LOG, { flags: 'a' })
      : process.stdout;
    app.use(morgan('combined', { stream: accessLogStream }));
  }
  // --- MCP reverse proxy ---
  // Mounted before the body parsers so request bodies stream through
  // untouched, and before session/rate-limit/CSRF: MCP clients authenticate
  // per-request with a Bearer API key or OAuth access token (forwarded by the
  // MCP server back to /api/v1), not cookies, so none of the cookie-oriented
  // middleware applies. mcpAuth validates the Bearer first and answers 401
  // with the OAuth discovery challenge
  // (mie-opensource-landing/docs/developers/oauth.md).
  if (mcpServerUrl) {
    const { createMcpProxy } = require('./middlewares/mcp-proxy');
    const { mcpAuth } = require('./middlewares/mcp-auth');
    app.use('/mcp', mcpAuth, createMcpProxy(mcpServerUrl));
  }

  // `mieweb login` redeems its one-time code here. Registered before the body
  // parsers (it has its own 4 KB one) and the session/CSRF middleware: the
  // CLI has no session, and the code in the body is its only credential.
  app.post('/api/v1/auth/cli/token', require('./routers/api/v1/cli-auth').tokenRoute);

  // Cross-device CLI login uses a private device credential, not a browser
  // cookie. Only these JSON requests bypass session/CSRF; the HTML consent
  // form at /device continues through the ordinary browser middleware below.
  const cliDeviceAuth = require('./routers/api/v1/cli-device-auth');
  app.post('/api/v1/auth/cli/device', cliDeviceAuth.startRoute);
  app.post('/api/v1/auth/cli/device/token', cliDeviceAuth.tokenRoute);
  app.post('/api/v1/auth/cli/device/cancel', cliDeviceAuth.cancelRoute);

  // --- OAuth 2.1 authorization server (MCP clients, issue #512) ---
  // oidc-provider at /oauth plus discovery: called by MCP clients with
  // neither a session cookie nor a Bearer token, so registered before the
  // body parsers (they bring their own, size-capped), the session and the
  // CSRF guard. The browser interaction (/oauth/interaction, sign-in check and
  // consent) is mounted below, after the session and csrfGuard. See
  // mie-opensource-landing/docs/developers/oauth.md.
  const oauth = require('./resources/oauth/router').createOAuthRouters({
    cookieKeys: [].concat(sessionSecrets),
  });
  app.use('/.well-known', oauth.wellKnownRouter);
  app.use('/oauth', oauth.providerRouter);

  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Configure session store
  const sessionStore = new SequelizeStore({
    db: sequelize,
  });
  // The store's expired-session sweeper (setInterval, no stop API) must not
  // keep the process alive on its own: in production the listening socket
  // does that, and test runners need the event loop to drain to exit.
  if (sessionStore._expirationInterval?.unref) {
    sessionStore._expirationInterval.unref();
  }

  app.use(session({
    secret: sessionSecrets,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      // 'auto' derives `secure` from the request protocol (honoring `trust
      // proxy` and X-Forwarded-Proto from nginx) rather than NODE_ENV, so
      // the flag tracks the actual transport — set on HTTPS, omitted on
      // plain HTTP bootstrap/dev access. Same semantics as the previous
      // per-request function form, but statically analyzable (CodeQL
      // js/clear-text-cookie).
      secure: 'auto',
      maxAge: 24 * 60 * 60 * 1000, // 24 hours
      sameSite: 'lax',
    }
  }));

  app.use(express.static('public'));

  // Public one-click unsubscribe (RFC 8058) — mounted before the CSRF guard
  // because requests come from recipients' mail clients with no session or
  // token (authentication is the encrypted unsubscribe token itself). Served
  // without oauth2-proxy interference via the dedicated /u/ location in the
  // agent's nginx template.
  app.use('/u', require('./routers/unsubscribe'));

  // CSRF guard for every handler that can see the session cookie (CodeQL
  // js/missing-token-validation). Behavior-preserving: csrfGuard skips
  // GET/HEAD/OPTIONS and Bearer-only requests, and every state-changing
  // route lives under /api/v1 where the v1 router already applies it — this
  // additionally covers the GET-only surfaces (swagger, SPA, static) and
  // rejects mutations to unknown paths early. Mounted after the
  // rate limiter so CSRF 403s still count against the failure budget; the
  // v1 router keeps its own csrfGuard so it stays safe mounted standalone.
  const { csrfGuard, jsonErrorHandler } = require('./middlewares/api');
  app.use(csrfGuard);

  // --- Mount Routers ---
  const apiV1Router = require('./routers/api/v1');

  app.use('/api/v1', apiV1Router);

  // OAuth sign-in check + consent: needs the browser session; the consent
  // POST is CSRF-protected by the app-level csrfGuard above.
  app.use('/oauth/interaction', oauth.interactionRouter);

  // --- API Documentation (Swagger UI) ---
  // Swagger UI at /api documents the versioned v1 API (the spec also served at /api/v1/openapi.*).
  const openapiSpec = YAML.load(path.join(__dirname, 'openapi.v1.yaml'));
  app.get('/api/openapi.json', (req, res) => res.json(openapiSpec));
  app.get('/api/openapi.yaml', (req, res) => {
    res.type('text/yaml').sendFile(path.join(__dirname, 'openapi.v1.yaml'));
  });
  app.use('/api', swaggerUi.serve, swaggerUi.setup(openapiSpec, {
    customSiteTitle: 'Create-a-Container API',
  }));

  // --- SPA: serve compiled React app for everything else ---
  const clientDist = path.join(__dirname, 'client', 'dist');
  app.use(express.static(clientDist));
  app.get(/^\/(?!api(\/|$)).*$/, (req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });

  // Final error handler. Failures inside /api/v1 are already formatted by the
  // v1 router's own jsonErrorHandler; this catches errors raised before the
  // router is reached (notably the app-level csrfGuard) and errors from the
  // non-API surfaces, keeping the JSON error envelope instead of Express's
  // default HTML page with a stack trace.
  app.use(jsonErrorHandler);

  return app;
}

module.exports = { buildApp };
