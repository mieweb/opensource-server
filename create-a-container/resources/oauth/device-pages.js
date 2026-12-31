/**
 * Pages oidc-provider renders for the device flow (RFC 8628), used by
 * `mieweb login` and third-party CLIs (views/oauth/device-*.ejs):
 *
 *   GET  /oauth/device             type the code shown by the app
 *   POST /oauth/device             (the code) -> sign-in and consent
 *   GET  /oauth/device/resume/...  done
 *
 * Sign-in and consent are the manager's own interaction pages
 * (controller.js), like the authorization code flow; the consent page names
 * the client and shows where the request came from.
 *
 * Phishing: anyone can start a device flow and send someone the link. So,
 * like `gh`, the user always types the code (controller.ignorePrefilledCode
 * drops a code in the link), and typing it is the confirmation: the entry
 * form sends the provider's `confirm` field, which skips its separate
 * confirmation page.
 *
 * The forms are ours, not the provider's prebuilt HTML: they post to the
 * provider's code_verification route with its XSRF secret from the session.
 */

const { setPage } = require('./views');

function form(ctx) {
  return { action: ctx.oidc.urlFor('code_verification'), xsrf: ctx.oidc.session.state.secret };
}

/** features.deviceFlow.userCodeInputSource: also renders device flow errors. */
async function userCodeInputSource(ctx, _form, _out, err) {
  await setPage(ctx, 'device-input', {
    title: 'Sign in a device',
    ...form(ctx),
    error: err ? err.name : null,
    userCode: err?.userCode || '',
  });
}

/**
 * features.deviceFlow.userCodeConfirmSource. Not reached from our entry page
 * (it confirms); kept for a POST without `confirm`.
 */
async function userCodeConfirmSource(ctx, _form, client, _deviceInfo, userCode) {
  await setPage(ctx, 'device-confirm', {
    title: 'Confirm the code',
    ...form(ctx),
    clientName: client.clientName || client.clientId,
    issuer: ctx.oidc.issuer,
    userCode,
  });
}

/** features.deviceFlow.successSource */
async function successSource(ctx) {
  await setPage(ctx, 'device-success', {
    title: 'Signed in',
    clientName: ctx.oidc.client?.clientName || 'The app',
    user: ctx.oidc.session?.accountId || null,
  });
}

module.exports = { userCodeInputSource, userCodeConfirmSource, successSource };
