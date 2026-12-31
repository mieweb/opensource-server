/**
 * Server-rendered OAuth pages (consent, errors, device sign-in), outside the
 * SPA: views/oauth/<view>.ejs inside views/oauth/page.ejs, like
 * routers/unsubscribe.js. Locked down by default: no scripts, no framing, no
 * caching.
 */

const path = require('path');
const ejs = require('ejs');

const VIEWS = path.join(__dirname, '..', '..', 'views', 'oauth');

/**
 * Response headers for a page.
 * @param {string} [formTarget] Extra `form-action` source. Chromium/WebKit apply
 *   `form-action` to the redirects that follow a form submission too, so a page
 *   whose POST is redirected to another origin (loopback port, custom scheme)
 *   must allow it here.
 */
function pageHeaders(formTarget) {
  return {
    'Cache-Control': 'no-store',
    'Content-Security-Policy':
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formTarget ? ` ${formTarget}` : ''}; base-uri 'none'; frame-ancestors 'none'`,
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  };
}

/** HTML of views/oauth/<view>.ejs in the page chrome; `data.title` is the page title. */
async function renderPage(view, data) {
  const body = await ejs.renderFile(path.join(VIEWS, `${view}.ejs`), data);
  return ejs.renderFile(path.join(VIEWS, 'page.ejs'), { title: data.title, body });
}

/** Send a page with Express. */
async function sendPage(res, status, view, data, formTarget) {
  const html = await renderPage(view, data);
  return res.status(status).set(pageHeaders(formTarget)).type('html').send(html);
}

/** Answer a Koa (oidc-provider) request with a page; the provider has set the status. */
async function setPage(ctx, view, data) {
  ctx.set(pageHeaders());
  ctx.type = 'html';
  ctx.body = await renderPage(view, data);
}

module.exports = { pageHeaders, renderPage, sendPage, setPage };
