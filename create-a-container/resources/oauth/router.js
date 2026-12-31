/**
 * OAuth 2.1 authorization server routes (oidc-provider). Three routers
 * because they sit at different points of the app middleware stack (app.js):
 *
 *   wellKnownRouter    /.well-known/*  discovery, unauthenticated GETs
 *   providerRouter     /oauth/*        everything the provider answers. Called
 *                      by MCP clients with no session cookie and no Bearer
 *                      token, so mounted BEFORE session + csrfGuard, with
 *                      rate limits. There is no /oauth/register: no dynamic
 *                      client registration, on purpose (see
 *                      mie-opensource-landing/docs/developers/oauth.md)
 *   interactionRouter  /oauth/interaction/:uid  sign-in check + consent page.
 *                      Needs the manager session; the consent POST stays
 *                      CSRF-protected, so mounted after both
 */

const express = require('express');
const { createProviderRegistry } = require('./provider');
const { createController } = require('./controller');
const { rateLimit } = require('../../middlewares/rate-limit');

const MINUTE = 60 * 1000;

/**
 * @param {object} opts
 * @param {string[]} opts.cookieKeys keys for the provider's own signed cookies
 */
function createOAuthRouters({ cookieKeys }) {
  const ctrl = createController(createProviderRegistry({ cookieKeys }));

  const wellKnownRouter = express.Router();
  wellKnownRouter.get('/oauth-protected-resource', ctrl.protectedResource(''));
  wellKnownRouter.get('/oauth-protected-resource/mcp', ctrl.protectedResource('/mcp'));
  wellKnownRouter.all('/oauth-authorization-server', ctrl.rootDiscovery);
  // Not an OpenID provider yet (see hideOpenId in provider.js; OpenID Connect
  // is a follow-up): a plain 404 rather than the SPA's HTML.
  wellKnownRouter.all('/openid-configuration', (req, res) => res.status(404).json({ error: 'not_found' }));

  const providerRouter = express.Router();
  const limit = (windowMs, max) => rateLimit({ windowMs, max, onLimit: ctrl.rateLimited });
  const tokenLimit = limit(MINUTE, 60);
  const body = [express.urlencoded({ extended: false, limit: '16kb' }), express.json({ limit: '16kb' })];
  // Leave the browser interaction to interactionRouter (mounted later).
  providerRouter.use('/interaction', (req, res, next) => next('router'));
  providerRouter.get('/authorize', ctrl.normalizeScope);
  providerRouter.post('/authorize', ...body, ctrl.normalizeScope);
  providerRouter.post(['/token', '/revoke'], tokenLimit, ...body, ctrl.hashClientSecret);
  providerRouter.post('/token', ctrl.checkScope, ctrl.deviceSlowDown, ctrl.sweepSometimes);
  // Device flow: starting one, and the code entry page, where the limit also
  // bounds guessing user codes.
  providerRouter.post('/device/auth', limit(MINUTE, 10), ...body, ctrl.checkScope);
  providerRouter.all('/device', limit(MINUTE, 30), ctrl.ignorePrefilledCode);
  providerRouter.use(ctrl.oauthErrorHandler);
  providerRouter.use(ctrl.provider);

  const interactionRouter = express.Router();
  interactionRouter.get('/:uid', ctrl.interactionGet);
  interactionRouter.post('/:uid', ctrl.interactionPost);

  return { wellKnownRouter, providerRouter, interactionRouter };
}

module.exports = { createOAuthRouters };
