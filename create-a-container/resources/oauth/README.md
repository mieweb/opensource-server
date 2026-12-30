# OAuth 2.1 authorization server

The manager is its own authorization server for MCP clients (issue #511), built on [`oidc-provider`](https://github.com/panva/node-oidc-provider). A client configured with only `https://<manager>/mcp` discovers the server, registers itself, sends the user through the manager's normal sign-in, and gets a manager-issued token.

Follows the [MCP authorization spec 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization): RFC 9728 protected resource metadata, RFC 8414 server metadata, Client ID Metadata Documents and RFC 7591 dynamic registration, PKCE S256, RFC 8707 resource indicators, RFC 9207 `iss`.

| Endpoint | Served by |
|---|---|
| `GET /.well-known/oauth-protected-resource[/mcp]` | manager (RFC 9728) |
| `GET /.well-known/oauth-authorization-server` | provider, re-served at the origin root (`/.well-known/openid-configuration` is a 404: not an OpenID provider yet) |
| `POST /oauth/register` | manager policy check, then provider (RFC 7591) |
| `GET /oauth/authorize` | missing scope defaulted (see below), then provider (code + PKCE S256) |
| `GET/POST /oauth/interaction/:uid` | manager: sign-in check and consent page |
| `POST /oauth/token` | client-secret hashing, then provider (`authorization_code`, rotating `refresh_token`) |
| `POST /oauth/revoke` | client-secret hashing, then provider (RFC 7009) |

```mermaid
sequenceDiagram
    participant C as MCP client
    participant B as Browser
    participant P as oidc-provider (/oauth)
    participant M as Manager (/oauth/interaction, /login)
    C->>P: POST /oauth/register (or client_id = metadata URL)
    C->>B: open /oauth/authorize?...code_challenge...
    B->>P: GET /oauth/authorize
    P->>B: 303 /oauth/interaction/:uid
    B->>M: GET /oauth/interaction/:uid
    alt no manager session
        M->>B: 302 /login?redirect=... (or OIDC login)
        B->>M: back to /oauth/interaction/:uid
    end
    M->>B: consent page (client name, redirect host)
    B->>M: POST /oauth/interaction/:uid (CSRF token)
    M->>P: interactionFinished(login + grant)
    P->>B: 303 redirect_uri?code&state&iss
    B->>C: code
    C->>P: POST /oauth/token (code_verifier)
    P->>C: access_token + refresh_token
```

## Files

| File | Role |
|---|---|
| `provider.js` | Provider configuration; one Provider per public origin, cached |
| `adapter.js` | Provider storage on the `OAuthPayloads` table; hashes tokens and client secrets |
| `repository.js` | Queries on `OAuthPayloads` |
| `router.js` | Three routers mounted at different points of `app.js` (see below) |
| `controller.js` | Interaction (sign-in check + consent), root discovery, pre-provider checks, errors |
| `views.js` | Renders `views/oauth/*.ejs` with locked-down headers |
| `service/policy.js` | Scope, TTLs, redirect URI policy, registration rules, `resource` check |
| `service/consent.js` | Client display info, creating the grant on approval |
| `service/client-auth.js` | Hash presented client secrets; move them to the registered auth method |
| `service/metadata.js` | Protected resource metadata |
| `service/sweep.js` | Removes expired records, dead grants, unused dynamic clients |

## Decisions

- **`oidc-provider`, not hand-rolled.** It implements the protocol (PKCE, code binding, refresh rotation with reuse detection, client authentication, Client ID Metadata Documents with an SSRF-guarded fetch, `iss`, resource indicators); the manager keeps sign-in, consent, storage and policy. It's ESM-only; Node 24 (what the manager runs) loads it from CommonJS with `require()`. Jest can't, so tests load it through `tests/oidc-provider-native.js`.
- **Sign-in is the existing login.** The provider's interaction URL is `/oauth/interaction/:uid`. Without a manager session it redirects to `/login?redirect=…`, or straight to the OIDC login when OIDC is enabled. The provider's own login step is answered silently from the manager session.
- **Two sessions, one source of truth.** The provider keeps an internal session; the manager session always wins. If they disagree (another user signed in), the stale provider session is deleted and the authorization restarts. Tokens don't expire with the provider session (`expiresWithSession: false`).
- **Issuer per origin.** A Provider's issuer is fixed at construction, but the manager derives its public origin from each request (`trust proxy`). Providers are cached per origin (LRU of 16, since Host headers are client-controlled); they share one database.
- **Middleware placement.** `/.well-known/*` and the provider at `/oauth` are mounted before the body parsers, session and `csrfGuard` (clients have neither a session nor a Bearer token). `/oauth/interaction` is mounted after them; the consent POST is CSRF-protected.
- **One scope, `full_access`** (GitHub-style name). Tokens carry the user's full permissions, like API keys. Admin status is derived from group membership on every request. A request without `scope` gets `full_access`, the documented default (RFC 6749 §3.3; MCP clients may omit it). `offline_access` is accepted and ignored (refresh tokens are issued by grant type). A request naming any other scope we don't grant (`openid`, a future `containers:read`…) fails closed with `invalid_scope`, sent to the client's redirect URI before sign-in or consent: a client asking for something else never gets full access instead. `openid` is hidden: `oidc-provider` always has it, so `hideOpenId` (provider.js) drops it from discovery and `/.well-known/openid-configuration` is a 404. OpenID Connect (ID tokens, persistent signing keys, scope enforcement) and finer scopes are a follow-up; adding them removes the hiding.
- **Secrets at rest.** Token-like records are keyed by SHA-256 of the token, and the copy of the token inside the payload (`jti`) is hashed too. Client secrets are stored as `sha256:<hex>`; `service/client-auth.js` hashes the presented secret before the provider compares it.
- **Audience = manager origin.** The MCP server (`manager-control-program`) forwards the caller's token to `/api/v1` on the same manager (`ForwardAuthorizationHeader`). Both are served by the same origin and trust the same authorization server, so one audience covers `/mcp` and `/api/v1`. This is not the token passthrough the MCP spec forbids: the token never goes to a service with a different authorization server.
- **Open registration guardrails.** Rate limits; redirect URI policy (https, loopback http on any port, private-use schemes like `vscode://`) checked before the provider; PKCE S256 only; no implicit flow; consent page with client name and redirect host on every authorization; rotating refresh tokens; revoking any token revokes the grant's tokens; sweep of unused clients.
- **Pages are EJS views** (`views/oauth/*.ejs` in `page.ejs`, rendered by `views.js`), like `routers/unsubscribe.js`.
