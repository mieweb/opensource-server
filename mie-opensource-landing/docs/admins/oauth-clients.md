# OAuth Clients

Applications sign in to the Manager's OAuth server with a [Client ID Metadata Document](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/): their client ID is an https URL to a JSON document describing them, which the Manager fetches. To use a document without fetching it, put a copy in the Manager's metadata directory:

| | |
|---|---|
| Directory | `/etc/opensource-server/oauth-metadata.d/*.json` |
| Override | `OPENSOURCE_SERVER_OAUTH_METADATA_DIRECTORY` in `/etc/default/container-creator` |
| Shipped | `mieweb-cli.json`, for `mieweb login` ([mieweb CLI](../users/mieweb-cli-deploy.md#authentication)) |
| Applied | at startup: `systemctl restart container-creator` |

Uses:

- **Air-gapped Managers.** A Manager that can't reach the internet can't fetch documents. Copy each client's published document here, for example VS Code's `https://vscode.dev/oauth/client-metadata.json`.
- **Command-line tools that only use the device flow** (`"response_types": []`). A fetched document can't be device-only yet ([oauth-wg #131](https://github.com/oauth-wg/draft-ietf-oauth-client-id-metadata-document/issues/131)); one in this directory can.

```json
{
  "client_id": "https://tools.example.com/oauth/other-cli.json",
  "client_name": "Other CLI",
  "grant_types": ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
  "response_types": [],
  "redirect_uris": [],
  "token_endpoint_auth_method": "none"
}
```

Each file gets the same checks as a fetched document. The Manager skips a file that fails them and logs why (`journalctl -u container-creator | grep 'OAuth: skipped'`):

- `client_id` is an https URL. The consent page and **Authorized apps** show its host.
- Public clients only: `token_endpoint_auth_method` is `none`, no `client_secret`.
- Grant types: `authorization_code`, `refresh_token` and the device code grant. Not `client_credentials`; use an [OAuth client](../users/creating-containers/api-keys.md) for that.
- Redirect URIs: https, `http` on a loopback address (any port), or a private-use scheme such as `vscode://`. The code flow needs at least one.
- One file per `client_id`; a later file (by name) with the same `client_id` is skipped.

!!! warning
    - Don't delete or rename `mieweb-cli.json`: `mieweb login` stops working. On Debian, package upgrades keep your edits to it and don't restore it once deleted.
    - A copy doesn't follow changes to the published document. Update it when the application changes its redirect URIs or name.
    - The consent page shows the `client_id`, whose host normally vouches for the application's details. For a file here, that's your word for it: only add documents you copied from the application's publisher.
