# Adding Authentication

Protect an HTTP or HTTPS service with [oauth2-proxy](../admins/core-concepts/external-domains.md#authentication). The proxy handles sign-in and tells your app who the user is.

## Turn on authentication

1. Make sure the external domain your service uses has an **oauth2-proxy URL** configured. This is an admin setup — if it isn't set, ask your environment administrator (see [External Domains — Authentication](../admins/core-concepts/external-domains.md#authentication)).
2. When [creating or editing the container](creating-containers/web-gui.md), turn on **Require authentication** for the service. Leave **Authentication exceptions** empty to protect every application route.
3. Save the container. Once the site agent applies the settings, visitors who haven't signed in are redirected to the sign-in page on protected routes.

## Authentication exceptions

To accept health probes or webhook deliveries without an interactive sign-in, enter one public path per line under **Authentication exceptions**. Use the narrowest rule that covers the endpoint.

| Rule | Skips sign-in | Still requires sign-in |
|------|---------------|------------------------|
| `/health` | `/health`, `/health?probe=1` | `/health/`, `/healthz` |
| `/api/webhooks/*` | `/api/webhooks/`, `/api/webhooks/order` | `/api/webhooks`, `/api/webhooks-old` |
| `/.well-known/*` | `/.well-known/example` | `/.well-known` |
| `/` | The home page | `/dashboard` |

NGINX matches the normalized path case-sensitively and ignores the query string. Only a final `/*` matches a whole directory. Each service can have up to 32 unique paths of up to 256 characters each. Use ASCII letters, digits, `.`, `_`, `-` and `~` within path segments. The Manager rejects `/*`, repeated slashes, `.` or `..` segments, and the reserved paths `/oauth2` and `/_osaas_accounting` and their descendants.

!!! warning "Public routes receive no proxy identity"
    Exceptions apply to **every HTTP method**, even when the visitor has signed in. NGINX removes all five [identity headers](#identity-headers-server-side) on these routes. Your app must verify webhook signatures or other credentials itself. It still receives the request body and any `Authorization` header.

!!! note "Public requests count as activity"
    Webhook deliveries, visits to public pages, and health checks all count toward the service's **Last Access** time. The proxy reports activity at most once every 10 minutes per service. Regular health checks can keep a container running under the [planned idle shutdown policy](../developers/idle-shutdown.md#idle-rule). To let the container go idle, monitor its status without sending requests through the public proxy.

To protect a route again, remove its rule and save. Turning off **Require authentication** makes the entire service public and clears its exceptions.

For the container API, set `authRequired` to `true` and supply `authExceptions` on the service. For example, to update existing service `42` in a container PUT request, send the following body.

```json
{
  "services": {
    "web": {
      "id": 42,
      "authRequired": true,
      "authExceptions": ["/health", "/api/webhooks/*"]
    }
  }
}
```

Omit `authExceptions` to keep the saved list when authentication stays enabled. Send `[]` to clear it.

## Identity headers (server-side)

Every authenticated request arrives at your backend with a **stable set of headers** describing the signed-in user. The names are always the same, so your app can rely on them:

| Header | Description |
|--------|-------------|
| `X-User` | Stable, unique user id (the identity provider's `sub` claim). Treat it as an opaque key — it isn't guaranteed to be human-readable. |
| `X-Preferred-Username` | Human-friendly username (when the user has one) |
| `X-Email` | User's email |
| `X-Groups` | Comma-separated list of the user's groups |
| `X-Access-Token` | The user's access token, for calling other APIs on their behalf (see below). May be absent depending on how the domain is configured. |

!!! tip "Which header to use for what"
    Use `X-User` as the **stable key** to identify a user in your database or logs — it never changes, even if they rename themselves or change email. To **display** a name, use `X-Preferred-Username` (falling back to `X-Email`); `X-User` may be an opaque id (such as a UUID) and isn't guaranteed to be meaningful to a person.

Reading them is trivial — they are ordinary request headers. Example in Node/Express:

```js
app.get('/', (req, res) => {
  const user = {
    id: req.get('X-User'),
    username: req.get('X-Preferred-Username'),
    email: req.get('X-Email'),
    groups: (req.get('X-Groups') || '').split(',').filter(Boolean),
  };
  res.json({ user });
});
```

!!! warning "Trust boundary"
    On protected routes, the proxy overwrites client-supplied identity headers. Only trust these headers if the backend can be reached exclusively through that proxy. Avoid exposing the same backend on an unprotected port or hostname, and keep the headers private.

## Reading and verifying the access token

If you need more than the identity headers above — for example to call another API on the user's behalf, or to read custom claims — use the access token from the `X-Access-Token` header. (If that header isn't present, access-token passthrough isn't enabled for your domain; ask your administrator.)

Whether that token is a **JWT** depends on your identity provider:

- **Providers that issue JWT access tokens** (Keycloak, Microsoft Entra ID, Auth0, etc.) — you can decode and verify it.
- **Providers that issue opaque tokens** (e.g. plain Google OAuth) — the token is not a JWT; treat it as a bearer string and validate it by calling the provider's introspection/userinfo endpoint instead.

### Decode (no verification)

A JWT is three base64url segments (`header.payload.signature`). Decoding the payload gives you the claims, but **decoding is not verification** — never make an authorization decision on a decoded-but-unverified token that came from an untrusted source.

```js
function decodeJwtPayload(token) {
  const payload = token.split('.')[1];
  const json = Buffer.from(payload, 'base64url').toString('utf8');
  return JSON.parse(json);
}
```

### Verify (recommended)

Verify the signature against your IdP's public keys (JWKS) and check the standard claims (`iss`, `aud`, `exp`). Use a maintained library rather than hand-rolling this.

```js
import { createRemoteJWKSet, jwtVerify } from 'jose';

// Your IdP's JWKS endpoint, e.g. from its OIDC discovery document
// (<issuer>/.well-known/openid-configuration -> "jwks_uri").
const JWKS = createRemoteJWKSet(new URL(process.env.OIDC_JWKS_URI));

async function verifyAccessToken(token) {
  const { payload } = await jwtVerify(token, JWKS, {
    issuer: process.env.OIDC_ISSUER,      // expected "iss"
    audience: process.env.OIDC_AUDIENCE,  // expected "aud" (your client/app id)
  });
  return payload; // verified claims
}
```

!!! tip
    The values you need (`OIDC_ISSUER`, `OIDC_JWKS_URI`, `OIDC_AUDIENCE`) come from the same identity provider oauth2-proxy is configured against. Ask the administrator who set up the **oauth2-proxy URL** for the domain, or read them from the provider's discovery document at `<issuer>/.well-known/openid-configuration`.

!!! warning
    `X-Access-Token` is a credential. Do not log it, return it to the browser, or send it anywhere other than the API it is intended for.

## Static / "serverless" frontends: `/oauth2/userinfo`

A single-page app, static site, or any frontend with **no backend of its own** cannot read the identity headers (those are added between NGINX and a backend, not visible to the browser). Instead, oauth2-proxy exposes a JSON endpoint on the app's own origin:

```
GET https://app.example.com/oauth2/userinfo
```

Because `/oauth2/*` is served on your app's own hostname, the browser sends the session cookie automatically — just include credentials:

```js
const res = await fetch('/oauth2/userinfo', { credentials: 'include' });
if (res.status === 401) {
  // Not signed in — send the user through sign-in, then back here.
  window.location.href =
    '/oauth2/sign_in?rd=' + encodeURIComponent(window.location.href);
} else {
  const user = await res.json();
  // { user, email, groups, preferredUsername, additionalClaims }
  console.log(user.preferredUsername, user.email, user.groups);
}
```

The response is JSON with this shape:

```json
{
  "user": "a1b2c3d4",
  "email": "jane@example.com",
  "groups": ["developers", "admins"],
  "preferredUsername": "jane",
  "additionalClaims": {}
}
```

| Field | Description |
|-------|-------------|
| `user` | Stable, unique user id (the provider's `sub` claim) — treat as an opaque key; not guaranteed to be human-readable |
| `email` | User's email |
| `groups` | Array of group names (omitted if none) |
| `preferredUsername` | Human-friendly username (omitted if the user doesn't have one) |
| `additionalClaims` | Any extra identity claims configured for your domain (omitted if none) |

!!! warning "`/oauth2/userinfo` is for display, not authorization"
    This endpoint reflects the browser's own session, so it is fine for personalizing the UI (showing a name, hiding admin links). It is **not** an authorization mechanism — a static frontend cannot keep secrets, and a determined user controls their own browser. Enforce access control on the **server** side: keep sensitive data behind a Require-auth backend (which reads the trusted identity headers) or behind an API that verifies the token.

### Helpful oauth2-proxy endpoints from the browser

| Endpoint | Purpose |
|----------|---------|
| `/oauth2/userinfo` | JSON identity of the current session (`401` if not signed in) |
| `/oauth2/sign_in?rd=<return-url>` | Start sign-in, then return to `<return-url>` |
| `/oauth2/sign_out?rd=<return-url>` | Clear the oauth2-proxy session cookie |

!!! note
    The `/oauth2` prefix is the default. If the administrator changed oauth2-proxy's `--proxy-prefix`, these paths change accordingly.
