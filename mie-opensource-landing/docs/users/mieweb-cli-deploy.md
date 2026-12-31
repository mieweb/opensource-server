# Deploying with the mieweb CLI

With Node.js 22.18 or newer, sign in to MIE's Manager and check your account from any directory:

```sh
npx mieweb login
npx mieweb whoami
```

If `mieweb` is already installed, use `mieweb login` and `mieweb whoami` directly. To deploy, run `npx mieweb deploy` (or `mieweb deploy`) from your [`@mieweb/cloud` application](https://github.com/mieweb/cloud#using-the-mieweb-cli). The CLI includes the OS provider and defaults to `https://manager.os.mieweb.org`. For another cluster, [set its Manager URL](#setup) before signing in.

## What gets deployed

Each app gets **one container** on the site, named after `wrangler.jsonc` `name` (it must be a valid DNS label). The container runs the [`cloud` image](../developers/docker-images.md#converged-app-cloud):

- your app, copied from your local worktree and started with its package manager's `start` script (`npm`, `pnpm` or `yarn`, picked from the lockfile) on `$PORT` (default `8787`)
- MinIO, libSQL (`sqld`) and Valkey on `127.0.0.1`, backing the R2, D1/Vectorize and KV/Queue bindings
- a persistent read-write [volume](../admins/core-concepts/volumes.md) at `/mnt/data` for all datastore state

The app is exposed through one HTTP service at `https://<name>.<domain>`; the site's nginx terminates TLS in front of it. The container also publishes SSH (port 22) on a site port, which `deploy` uses to copy your code.

The provider owns the container's services: each deploy makes them match the HTTP service, SSH, and `targets.mieweb.services`. Services added in the web UI, or removed from `services`, are deleted on the next deploy.

### What `deploy` does

1. **Converge the container** through the Manager API. The first deploy creates it and waits for it to be provisioned. Later deploys change the container only when its configuration differs (services, environment variables, the data volume); otherwise this step makes no changes. If the image (or the GPU requirement) changes, the container is deleted and recreated. `/mnt/data` is kept across that recreate, so datastore contents survive.
2. **Wait for SSH** (retrying for up to 60 s while a new or rebuilt container finishes booting), then **sync your worktree** into `/opt/app/src` in the container (rsync-style: only changed files are sent):
   - Files are sent exactly as they are on disk. Whether a file is committed, staged, or untracked doesn't matter.
   - `.gitignore` rules are honored (including nested `.gitignore` files) and `.git/` is skipped. `.git/info/exclude` and your global git excludes are **not** applied.
   - Files you deleted locally are deleted in the container. Ignored paths in the container, such as `node_modules` and build output, are left alone.
3. **Restart the app** over the same SSH connection and **wait for it**. Dependencies are installed if `package.json` or the lockfile changed, then the `build` script runs if there is one, and their output is shown as it happens. Then the start command runs. `deploy` fails, showing the app's recent logs, if the install or build fails, or if the app stops within 5 seconds of starting.

So a code-only redeploy is just a file sync and a restart.

### SSH credentials

The sync uses a built-in SSH client, so you don't need `ssh` or `rsync` installed. It logs in as your Manager username (override with `targets.mieweb.sshUser` or `MIEWEB_OS_SSH_USER`) and tries your local credentials in this order:

1. your ssh-agent (`SSH_AUTH_SOCK`, or Pageant on Windows)
2. `~/.ssh/id_ed25519`, `id_ecdsa` and `id_rsa`, asking for the passphrase if a key is encrypted
3. your password, asked for in the terminal

Keys work when the public key is on your account. The whole sync uses one connection, so you're asked for a password at most once. With no terminal (e.g. in CI), password login is skipped and deploy fails with a hint unless a key or agent works.

The container's host key is trusted on first connection and pinned in `~/.mieweb/known_hosts`. A changed key is an error, except that the pin is cleared when `deploy` itself recreates the container.

## Setup

The defaults work for MIE's cluster. To use another installation, set `targets.mieweb.instanceUrl` to its Manager HTTPS origin in `mieweb.jsonc`. Run login, whoami and deploy from the directory containing that file so all three use the same Manager. Other deployment settings are optional:

```jsonc
{
  "targets": {
    "mieweb": {
      // The Manager site to deploy into. Optional: if omitted, deploy uses the
      // only site you can see, or asks (in a terminal) and tells you the value
      // to set here (CLIs that support it save the choice for you).
      // MIEWEB_OS_SITE_ID overrides it.
      "siteId": 1,
      "instanceUrl": "https://manager.example.org", // this deployment's Manager
      // Everything below is optional.
      "image": "ghcr.io/mieweb/opensource-server/cloud:main", // default: the cloud image of the same release as the provider; set a :<branch>/:sha-<sha> tag to test
      "port": 8787,                  // port the app listens on ($PORT)
      "domain": "apps.example.org",  // choose an external domain offered by that site
      "externalHostname": "my-app",  // default: wrangler.jsonc `name`
      "authRequired": false,         // put the site's auth proxy in front of the app
      "start": "npm run serve",      // start command (default: `<npm|pnpm|yarn> run start`)
      "sshUser": "alice",            // default: your Manager username
      "sshHost": "203.0.113.10",     // default: the container's published SSH host
      "sync": true,                  // false: converge the container only, don't copy code
      "services": [{ "type": "udp", "internalPort": 5060 }] // extra tcp/udp services (SSH is always added)
    }
  }
}
```

`mieweb.jsonc` holds **no secrets**.

## Authentication

`login` prints a Manager URL and a short code, and tries to open your browser at that URL. Like `gh auth login`, you type the code on that page. You can open the URL on your phone or another computer, including when the CLI runs on a remote server over SSH. No localhost listener or SSH port forwarding is needed.

Check that the page is on your Manager, type the code from your terminal, sign in (if you aren't already), and approve **mieweb CLI** (client ID `https://os.mieweb.org/oauth/mieweb-cli.json`). The consent page shows the IP address that started the request. Never enter a code someone sent you: anyone can start a sign-in and ask you to type its code.

This is the standard OAuth device authorization flow (RFC 8628) against Manager's own authorization server. The CLI waits through outbound HTTPS polling and receives an access token and a refresh token. Neither passes through the browser. The request expires after ten minutes; a denied or expired request issues nothing. If the CLI receives tokens but can't save them (for example, you press Ctrl-C at that moment), it revokes them.

The login is stored in `~/.mieweb/os.json` (mode `0600`), keyed by instance, so you can stay logged in to several instances at once. Access tokens last an hour and the CLI refreshes them automatically; a login unused for 30 days expires. Each login is listed as **mieweb CLI** under **Authorized apps** on the API Keys page, where you can revoke it. `whoami` shows the active account. `logout` revokes the login on Manager and removes it from the cache. Logging in again replaces (and revokes) the previous login.

Logins saved by CLI versions before OAuth sign-in were API keys. This CLI ignores them: run `mieweb login` again, and delete the old `mieweb-cli@<host>` key under **API Keys** if you like.

Other command-line tools can use the same flow: identify the tool with a [Client ID Metadata Document](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/) that lists the device grant (`urn:ietf:params:oauth:grant-type:device_code`), then follow RFC 8628 using the endpoints in `/.well-known/oauth-authorization-server`. Until [oauth-wg #131](https://github.com/oauth-wg/draft-ietf-oauth-client-id-metadata-document/issues/131) is resolved, the document must also list `authorization_code` with a redirect URI (for example `http://127.0.0.1/callback`), unless a Manager admin [pre-registers](../admins/oauth-clients.md) it. There's no dynamic client registration.

In CI, supply a [Manager API key](creating-containers/api-keys.md) as the `MIEWEB_OS_TOKEN` secret. It takes precedence over a cached login. Set `MIEWEB_OS_URL` in the job only if you need to override the configured Manager. Keep the key paired with the Manager that issued it.

## Environment variables in the container

The container's environment is replaced on every deploy with:

| Source | Variables |
| --- | --- |
| `wrangler.jsonc` `vars` | as declared (non-string values are JSON-encoded) |
| `MIEWEB_OS_SECRET_<NAME>` in the deploying shell | `<NAME>` (for secrets, e.g. `MIEWEB_OS_SECRET_API_KEY` → `API_KEY`) |
| Provider-managed | `PORT`, `MIEWEB_TARGET`, `MIEWEB_APP_START`, `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`, `MIEWEB_S3_ENDPOINT`, `MIEWEB_S3_ACCESS_KEY_ID`, `MIEWEB_S3_SECRET_ACCESS_KEY`, `MIEWEB_LIBSQL_URL`, `MIEWEB_VALKEY_URL` |
| Provider defaults (only if the app doesn't set them) | `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (the MinIO credentials, so S3 clients using the default credential chain, such as the `s3` binding driver, reach the local MinIO) and `AWS_REGION` (`us-east-1`) |

Values reach the app exactly as given, including quotes, backslashes, `$` and JSON. Names must be letters, digits and `_` (not starting with a digit, and not `__proto__`), and values can't contain line breaks; base64-encode multi-line secrets such as PEM keys. `deploy` fails rather than silently dropping anything.

The MinIO password is generated on the first deploy and reused after that. Variables added to the container through the web UI are removed on the next deploy.

## Other commands

| Command | Behavior |
| --- | --- |
| `mieweb destroy` | Deletes the container. The `/mnt/data` directory is kept on the site's shared volume storage and reattached when the **same owner** deploys the **same name** to the **same site** again; a different owner gets an empty one. |
| `mieweb dev` | Runs the Node host harness with the services configured in `targets.mieweb.bindings`. |
| `mieweb tail` | Streams the app's logs (`journalctl -u app.service`) over the same SSH connection deploy uses, so the same credentials apply. Shows the last 100 lines and keeps following until Ctrl-C. Options: `-n`/`--lines N`, `--no-follow`, and `--since <time>` (e.g. `-1h`, `"2026-10-01 12:00"`). |

## Testing against a local Manager

`make dev` runs the Manager at `http://localhost:3000` on SQLite with a simulated hypervisor and a seeded `localhost` site (id `1`). Supply an API key from this local Manager through `MIEWEB_OS_TOKEN`, then run:

```sh
MIEWEB_OS_URL=http://localhost:3000 npx mieweb deploy
```

The simulated hypervisor has no real SSH endpoint, so set `"sync": false` for this loop. The provider's live test suite (`pnpm test:live` in `packages/os-cloud-provider`) runs the same loop.
