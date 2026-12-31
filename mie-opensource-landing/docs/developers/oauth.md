# OAuth Authorization Server

The manager is its own OAuth 2.1 authorization server for MCP clients ([#511](https://github.com/mieweb/opensource-server/issues/511)) and its own CLI (`mieweb login`), built on [`oidc-provider`](https://github.com/panva/node-oidc-provider). A client configured with only `https://<manager>/mcp` discovers the server, identifies itself with a Client ID Metadata Document, sends the user through the manager's normal sign-in, and gets a manager-issued token. Command-line clients use the device authorization grant (RFC 8628).

Follows the [MCP authorization spec 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization): RFC 9728 protected resource metadata, RFC 8414 server metadata, Client ID Metadata Documents ([draft-ietf-oauth-client-id-metadata-document](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/)), PKCE S256, RFC 8707 resource indicators, RFC 9207 `iss`. **No dynamic client registration (RFC 7591), on purpose:** see below.

| Endpoint | Served by |
|---|---|
| `GET /.well-known/oauth-protected-resource[/mcp]` | manager (RFC 9728) |
| `GET /.well-known/oauth-authorization-server` | provider, re-served at the origin root (`/.well-known/openid-configuration` is a 404: not an OpenID provider yet) |
| `GET /oauth/authorize` | missing scope defaulted (see below), then provider (code + PKCE S256) |
| `GET/POST /oauth/interaction/:uid` | manager: sign-in check and consent page |
| `POST /oauth/device/auth` | scope check (unsupported: `invalid_scope`), then provider: starts a device authorization (RFC 8628) |
| `GET/POST /oauth/device` | provider, pages from `device-pages.js`: type the code (a code in the link is ignored) |
| `POST /oauth/token` | client-secret hashing and device `slow_down`, then provider (`authorization_code`, device code, rotating `refresh_token`, `client_credentials` for owned clients); triggers the hourly sweep |
| `POST /oauth/revoke` | client-secret hashing, then provider (RFC 7009) |

```mermaid
sequenceDiagram
    participant C as MCP client
    participant B as Browser
    participant P as oidc-provider (/oauth)
    participant M as Manager (/oauth/interaction, /login)
    C->>B: open /oauth/authorize?client_id=<metadata document URL>&code_challenge=...
    B->>P: GET /oauth/authorize
    P->>C: GET <metadata document URL> (SSRF-guarded; our redirect policy)
    P->>B: 303 /oauth/interaction/:uid
    B->>M: GET /oauth/interaction/:uid
    alt no manager session
        M->>B: 302 /login?redirect=... (or OIDC login)
        B->>M: back to /oauth/interaction/:uid
    end
    M->>B: consent page (client, document host, requested access, redirect host)
    B->>M: POST /oauth/interaction/:uid (CSRF token)
    M->>P: interactionFinished(login + grant)
    P->>B: 303 redirect_uri?code&state&iss
    B->>C: code
    C->>P: POST /oauth/token (code_verifier)
    P->>C: access_token + refresh_token
```

## Files

In `create-a-container/resources/oauth/`, plus pages in `create-a-container/views/oauth/`.

| File | Role |
|---|---|
| `provider.js` | Provider configuration; one Provider per public origin, cached |
| `adapter.js` | Provider storage on the `OAuthPayloads` table; hashes tokens |
| `repository.js` | Queries on `OAuthPayloads` |
| `router.js` | Three routers mounted at different points of `app.js` (see below) |
| `controller.js` | Interaction (sign-in check + consent), root discovery, pre-provider checks (scope, device flow), errors |
| `device-pages.js` | The device flow's code entry, confirmation (fallback) and success pages |
| `preregistered-clients.js` | Loads pre-registered metadata documents (`oauth-metadata.d`, see below) as static clients |
| `views.js` | Renders `views/oauth/*.ejs` with locked-down headers |
| `service/policy.js` | Scopes and their consent descriptions, TTLs, redirect URI policy, `resource` check |
| `service/consent.js` | Client, scope and redirect display info; creating the grant on approval |
| `service/metadata.js` | Protected resource metadata |
| `service/access-tokens.js` | Bearer validation for `apiAuth` and the `/mcp` gate |
| `service/grants.js` | List and revoke grants ("Authorized apps", `resources/oauth-grants`) |
| `service/owned-clients.js` | Client-credentials clients owned by a user (`resources/oauth-clients`) |
| `service/client-auth.js` | Hash presented client secrets (owned clients) before the provider compares them |
| `service/sweep.js` | Removes expired records and dead grants |

## Decisions

- **`oidc-provider`, not hand-rolled.** It implements the protocol (PKCE, code binding, refresh rotation with reuse detection, client authentication, Client ID Metadata Documents with an SSRF-guarded fetch (it refuses special-use addresses at connect time), `iss`, resource indicators); the manager keeps sign-in, consent, storage and policy. It's ESM-only; Node 24 (what the manager runs) loads it from CommonJS with `require()`. Jest can't, so tests load it through `create-a-container/tests/oidc-provider-native.js`.
- **Sign-in is the existing login.** The provider's interaction URL is `/oauth/interaction/:uid`. Without a manager session it redirects to `/login?redirect=…`, or straight to the OIDC login when OIDC is enabled. The provider's own login step is answered silently from the manager session.
- **Two sessions, one source of truth.** The provider keeps an internal session; the manager session always wins. If they disagree (another user signed in), the stale provider session is deleted and the authorization restarts. Tokens don't expire with the provider session (`expiresWithSession: false`).
- **Issuer per origin.** A Provider's issuer is fixed at construction, but the manager derives its public origin from each request (`trust proxy`). Providers are cached per origin (LRU of 16, since Host headers are client-controlled); they share one database.
- **Middleware placement.** `/.well-known/*` and the provider at `/oauth` are mounted before the body parsers, session and `csrfGuard` (clients have neither a session nor a Bearer token). `/oauth/interaction` is mounted after them; the consent POST is CSRF-protected.
- **One scope, `full_access`** (GitHub-style name). Tokens carry the user's full permissions, like API keys. Admin status is derived from group membership on every request. A request without `scope` gets `full_access`, the documented default (RFC 6749 §3.3; MCP clients may omit it). `offline_access` is accepted and ignored (refresh tokens are issued by grant type). A request naming any other scope we don't grant (`openid`, a future `containers:read`…) fails closed with `invalid_scope`, sent to the client's redirect URI before sign-in or consent: a client asking for something else never gets full access instead. `openid` is hidden: `oidc-provider` always has it, so `hideOpenId` (`provider.js`) drops it from discovery and `/.well-known/openid-configuration` is a 404. OpenID Connect (ID tokens, persistent signing keys, scope enforcement) and finer scopes are a follow-up; adding them removes the hiding.
- **Secrets at rest.** Token-like records are keyed by SHA-256 of the token, and the copy of the token inside the payload (`jti`) is hashed too. Owned clients' secrets are stored as `sha256:<hex>`; `service/client-auth.js` hashes the presented secret before the provider compares it.
- **Audience = manager origin.** The MCP server (`manager-control-program`) forwards the caller's token to `/api/v1` on the same manager (`ForwardAuthorizationHeader`). Both are served by the same origin and trust the same authorization server, so one audience covers `/mcp` and `/api/v1`. This is not the token passthrough the MCP spec forbids: the token never goes to a service with a different authorization server.
- **No dynamic client registration (RFC 7591), on purpose.** Third-party clients identify themselves only with Client ID Metadata Documents: the `client_id` is an https URL whose document the provider fetches. Reasons:
  - The [MCP authorization spec 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration) deprecates dynamic client registration ([PR #2858](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2858)): "New implementations should use Client ID Metadata Documents instead." It ranks clients' options as pre-registration, then metadata documents, then dynamic registration only as a fallback. (RFC 7591 itself is not deprecated by the IETF; this is MCP's deprecation.)
  - RFC 7591 §5: registered metadata is self-asserted, so a registered client's name proves nothing. A metadata document ties the name to the domain that serves it, which the consent page shows.
  - Open registration needs its own guardrails (rate limits, a policy check, sweeping unused clients) that would become dead code as clients move to metadata documents.
  - Clients that can't use a fetched document are pre-registered: owned clients a user creates on the API keys page, and metadata documents in `oauth-metadata.d`, `mieweb login`'s included (below).
  - Don't add an `/oauth/register` endpoint back; the rule is in `.github/copilot-instructions.md`.
- **Guardrails.** Per-IP rate limits on token and revocation; our redirect URI policy (https, loopback http on any port, private-use schemes like `vscode://`) and grant types (`authorization_code`, device code, `refresh_token`) applied to every metadata document (`allowClient`); metadata-document clients are public (`none`, PKCE S256 required); no implicit flow; a consent page on every authorization; rotating refresh tokens; revoking any token revokes the grant's tokens.
- **Consent page.** "**{client name}** wants access to your account on **{manager host}**" (the two names bold in the primary color), the client ID (its metadata document URL, whose host is what's verified; CIMD draft-03 §10.6), the requested access (one item per scope, with a description from `SCOPE_DESCRIPTIONS`), and, under the buttons, the redirect host, labeled "an app on this computer" for a loopback redirect (MCP: servers MUST show the redirect host and SHOULD warn about localhost-only redirect URIs). No logo: CIMD draft-03 §10.9 requires the server to fetch, verify and serve `logo_uri` itself. The pages use the SPA's look (`@mieweb/ui` BlueHive tokens, the auth layout's brand row), inline.
- **Client credentials act as the client's owner.** A user creates a confidential client on the API keys page (issue #518); its tokens act as that user, bounded by the user's permissions, like an API key. The owner lives in the row's `accountId` column, written only by the manager. No service accounts: they'd need their own permission model. Metadata-document clients can't use the grant: they can't hold a secret (`metadataDocumentAllowed`).
- **Pre-registered metadata documents (`oauth-metadata.d`).** The manager loads every `*.json` in `/etc/opensource-server/oauth-metadata.d` (`OPENSOURCE_SERVER_OAUTH_METADATA_DIRECTORY` overrides it) as static clients under their `client_id` URL, once per process, so it never fetches them. Each gets the fetched-document policy (`metadataProblem`), and must be a public client with an https `client_id`; a file that fails is skipped with a warning. Admins use it for air-gapped managers and device-only CLIs ([OAuth Clients](../admins/oauth-clients.md)).
- **`mieweb login` is a pre-registered metadata document.** Its `client_id` is `https://os.mieweb.org/oauth/mieweb-cli.json`, the same on every manager and across CLI versions. The document is `create-a-container/contrib/oauth-metadata.d/mieweb-cli.json`, installed by the package as a config file in `oauth-metadata.d` and published on os.mieweb.org through a symlink in `mie-opensource-landing/docs/oauth/`; air-gapped installs work. Being pre-registered is also why it can be device-only (`response_types: []`, per RFC 7591 §2 and RFC 8628 §3.1): a fetched document can't yet, since CIMD draft-03 §6 rejects an empty `response_types` intersection ([oauth-wg #131](https://github.com/oauth-wg/draft-ietf-oauth-client-id-metadata-document/issues/131), fix proposed in [#139](https://github.com/oauth-wg/draft-ietf-oauth-client-id-metadata-document/pull/139)). Until that lands, a third-party CLI's document needs a response type and a redirect URI too. Consent and "Authorized apps" show it like any metadata-document client (`os.mieweb.org`). It's a public client: anyone can start a sign-in as `mieweb login`, so identification proves who published the details, not who's asking.
- **Device flow (RFC 8628).** The defense against device-code phishing is the user typing the code, like `gh`: a code in the verification link is ignored (`ignorePrefilledCode`), the entry page warns never to enter a code someone sent, and typing it is the confirmation (the entry form sends the provider's `confirm` field, skipping its separate confirmation page). The consent page shows the requesting IP ("Requested from …") instead of a redirect. Device codes are hashed like other tokens and found by user code through the `userCode` column; polls closer than 5 s get `slow_down`. If the browser's provider session belongs to another user than the manager session, the device request is failed (it can't be restarted from the browser). This replaced the hand-rolled loopback (`/api/v1/auth/cli/callback`) and device (`/api/v1/auth/cli/device`) logins that minted API keys.
- **Pages are EJS views** (`views/oauth/*.ejs` in `page.ejs`, rendered by `views.js`), like `routers/unsubscribe.js`. The device pages build their own forms against the provider's `code_verification` route and XSRF secret instead of the provider's HTML.
