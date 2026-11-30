---
name: mieweb-os
description: Deploy, update, and debug applications on an opensource-server cluster such as os.mieweb.org or os.bionanomics.org. Use when a user points to a cluster homepage for hosting, asks to manage containers or port proxies through the Manager MCP, or wants deployments from GitHub Actions or an AI agent.
---

# Deploy to an MIE OpenSource cluster

Start with the homepage the user supplied. Follow its **Create a Container** or **Manager** link. Resolve four values separately: the Manager HTTPS origin, the signed-in account, the site ID, and the domain for the app. One Manager can serve several sites. A domain alias can serve another installation's documentation and links. The landing origin or the conventional `manager.<landing-host>` can be checked without credentials as candidates; a successful health response establishes reachability, not ownership or which site to use. If a link points to a different organization than the requested destination, verify the intended Manager and site before sending credentials. Site IDs and domain IDs belong to that Manager.

## Connect

1. Request `/api/v1/health` and `/api/openapi.json` on the candidate Manager without credentials. Expect JSON, a health status and the Manager API schema. A 200 HTML landing page is a different service. Use the API base path from the live schema.
2. Connect an MCP client to `<manager>/mcp` over Streamable HTTP. Supply the intended Manager's API key through the client's secret configuration as `Authorization: Bearer …`. Discover tools, call `get_session`, then `list_sites`. An anonymous client may be able to list tools. Verify the account before provisioning. If MCP is unavailable, the same operations are documented at `<manager>/api`.
3. Use the browser CLI login on a trusted workstation or a site-specific API key from the Manager. For interactive login, use the [standalone sign-in recipe](references/manager.md#sign-in-from-a-non-cloud-project) or install the provider in your [Cloud project](references/automation.md), then run `mieweb login --target mieweb --instance "$MANAGER"` and `MIEWEB_OS_URL="$MANAGER" mieweb whoami --target mieweb`. The CLI caches the key by exact origin. An exported `MIEWEB_OS_TOKEN` overrides that cache. Keep keys in the client or a secret store.
4. An agent without a configured MCP client can use the optional [read-only connection check](scripts/check_manager.py) from an installed copy of this skill:

   ```sh
   uv run --script scripts/check_manager.py "$MANAGER"
   uv run --script scripts/check_manager.py "$MANAGER" --cli-login
   ```

   Run from the skill directory and set `MANAGER` to the verified HTTPS origin. Use `--token-env NAME` for a secret already supplied in an environment variable. The first command checks public health and performs the MCP handshake. The second checks the account and lists site IDs. A missing login can be resolved in the Manager's browser flow while local application checks proceed.

## Select how the application will run

| Application | Deployment path |
| --- | --- |
| Existing PHP, Python, Go, JVM or other server | Provision a guest with the Manager. Install the application's release into it, or build a compatible OCI image with an enabled service. For a private repository, a generic image plus private artifact delivery keeps the source private. See [Manager operations](references/manager.md). |
| Node application using the `@mieweb/cloud` contract | Use the `mieweb` target, `wrangler.jsonc`, and the OS provider. It syncs the worktree over SSH and reconciles services and environment settings. See [Cloud and automation](references/automation.md). |
| GitHub event or AI-requested deployment | Run a reviewed workflow for that project's deployment path. Launchpad supports disposable previews from registry images. A durable app can use a workflow that updates the existing guest. See [Cloud and automation](references/automation.md). |

For any path, establish the actual release command, HTTP listener, health check, background workers, scheduled jobs, application key and persistent data. When reusable instructions are applied to a project, keep its build commands and test results in that project's runbook.

## Verify and operate

For an authorized experiment, use a uniquely named preview with synthetic data. If a matching name exists, inspect its owner, purpose and attached resources before using it. For a live release record the source commit or image tag/digest, Manager origin, site ID, Manager container ID, job ID and returned application URL. Keep credentials and environment values out of receipts.

After a change, verify the job's terminal state, the container's state, the intended external routes and access behavior, and a meaningful application operation. For a protected site test both a signed-out request and an authorized session. If cluster access or sign-in is unavailable, report the specific boundary between a local app test, a simulated Manager operation, and a live deployment. For subsequent updates, investigations or rollback, follow [Manager operations](references/manager.md#maintain-and-debug).
