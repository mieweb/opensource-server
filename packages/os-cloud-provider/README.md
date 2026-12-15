# `@mieweb/os-cloud-provider`

The opensource-server (os.mieweb.org) implementation of the
[`@mieweb/deploy-contract`](https://github.com/mieweb/cloud/tree/main/packages/deploy-contract)
`DeployProvider`. With it, `mieweb deploy --target mieweb` creates or updates
one container per app through the Manager API.

User documentation: [Deploying with the mieweb CLI](../../mie-opensource-landing/docs/users/mieweb-cli-deploy.md).
Example config: [`examples/mieweb.jsonc`](examples/mieweb.jsonc).

| Verb | Manager operations |
| --- | --- |
| `deploy` | `list_containers?hostname=` → `create_container` \| `update_container` (only when config differs) \| `delete_container`+`create_container` when the image or GPU requirement changes; poll `get_job`; `get_container` for the URL, VMID and SSH port; then wait for SSH and sync the worktree (honoring `.gitignore`) into `/opt/app/src` and restart `app.service` over SSH |
| `destroy` | `delete_container` (the `/mnt/data` volume is retained) |
| `exec` | Sends the executable and each argument directly to the Manager for a running container. Returns the guest exit status and separate stdout and stderr bytes. |
| `whoami` | `get_session` |
| `login` / `logout` | `/api/v1/auth/cli/device` browser approval and outbound HTTPS token polling / `delete_api_key` |
| `tail` | `get_container` for the SSH port, then `sudo journalctl -u app.service -f` over SSH (`-n/--lines N`, `--no-follow`, `--since <time>`) |
| `dev` | not implemented (there's no remote dev mode) |

`DeployResult.resources` holds one `{ kind: 'container', binding: <name>, id: <VMID> }`.

With an exec-capable CLI, provider and Manager, run a one-off command using
the site ID and the Manager container record ID from the guest's Manager URL.
The Manager record ID can differ from the Proxmox VMID in `DeployResult`.

```sh
mieweb exec --site 1 --container 12 -- node --version
```

Exec uses the same Manager login or `MIEWEB_OS_TOKEN` as deploy. On a Manager
with caller-scoped exec, the guest must have a POSIX `sh`, `sudo`, `setsid`, and a non-root
Linux account with the caller's exact Manager username. Guest and Manager UIDs
may differ. This applies to admins as well as owners. Use
`id -un` and `id -u` to check the guest identity. Exec works with SSH
unpublished. If the connection drops before the result arrives, check the
guest before retrying a command that changes state.

`login` prints a short verification code and a Manager URL. Open the URL on
any device, including a phone while the CLI runs on a server over SSH. Check
the Manager address and compare the browser's code with your terminal before
approving. The CLI opens no listener; it waits through outbound HTTPS requests
and retrieves the key using a separate private device credential. Requests
expire after five minutes and create no key until redeemed by the CLI. The
Manager must support the device login endpoints; update an older Manager or
use `MIEWEB_OS_TOKEN` with an API key created in the Manager UI.

Device cancellation is for failed or interrupted login attempts. While Manager
retains the request, cancelling after redemption revokes the issued API key;
clients must stop cancellation cleanup once the credential is successfully saved.

## Development

Node ≥ 22.18 runs the TypeScript sources directly (type stripping), so there's
no build step during development. The source uses only erasable syntax, and
relative imports end in `.ts`.

```sh
pnpm install
pnpm test          # unit + contract conformance against an in-process fake Manager
pnpm typecheck
pnpm build         # tsc → dist/ (ESM .js + .d.ts), run automatically on pack/publish
pnpm gen:types     # generate src/generated/manager-api.ts (gitignored) from the Manager's OpenAPI spec; typecheck and build run it
```

After `npm ci --prefix ../../create-a-container`, run
`pnpm test:auth-integration` to exercise the provider against a real Manager
with an isolated SQLite database and a separate browser session. It checks
pending approval, code comparison, key saving, identity, and logout, and fails
if login attempts to open a local listener. CI runs this on Node 22 and 24.

Notable libraries do the general-purpose work: [`openapi-fetch`](https://www.npmjs.com/package/openapi-fetch) is the Manager client, typed by the Manager's OpenAPI spec; [`p-retry`](https://www.npmjs.com/package/p-retry) handles retries (GETs on dropped connections, SSH while a container boots); [`open`](https://www.npmjs.com/package/open) opens the browser for `login`; [`read`](https://www.npmjs.com/package/read) handles terminal prompts; and [`shell-quote`](https://www.npmjs.com/package/shell-quote) quotes remote commands.

The code sync is pure JavaScript. It uses [`ssh2`](https://www.npmjs.com/package/ssh2) for SSH, [`ignore`](https://www.npmjs.com/package/ignore) for `.gitignore` rules, and [`tar-stream`](https://www.npmjs.com/package/tar-stream) for the upload, so no local `ssh` or `rsync` is needed. Authentication tries ssh-agent, then `~/.ssh/id_{ed25519,ecdsa,rsa}` (prompting for a passphrase if the key is encrypted), then keyboard-interactive or password prompts. `src/sync.ts` diffs the files by size, mtime and permissions, streams the changed ones as a tar into `sudo tar -x`, deletes removed files, and restarts the app. Tests drive it against an in-process `ssh2` server (`test/ssh.test.ts`) and a fake remote shell backed by a directory (`test/sync.test.ts`).

Live test against a real Manager (the code sync is disabled there, since DummyApi containers have no SSH) (`make dev` at the repo root: SQLite plus the
DummyApi hypervisor):

```sh
MIEWEB_OS_LIVE=1 MIEWEB_OS_URL=http://localhost:3000 MIEWEB_OS_TOKEN=<key> \
  MIEWEB_OS_SITE_ID=1 pnpm test:live
```

For a full end-to-end run on real Proxmox (the top-level `compose.yml` stack),
build `images/cloud` locally and stage it into the Proxmox template cache with
the stack's existing local-first skopeo pattern
(`skopeo copy docker-daemon:<image> … || skopeo copy docker://<image> …`). Then
set `targets.mieweb.image` to that reference and deploy. That run needs a
privileged host, so keep it behind a CI gate.

`@mieweb/deploy-contract` is a regular npm dependency (`^0.3.0`), so the provider installs with npm, pnpm or yarn from the public registry.

Releases: publishing a GitHub release of this repo publishes the provider to npm (`.github/workflows/release.yml`, job `publish-npm`), versioned from the release tag. Full releases are tagged `latest` and prereleases `next`. PRs publish preview builds to GitHub Packages (`os-cloud-provider-preview.yml`).
