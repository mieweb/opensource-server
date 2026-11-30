---
name: mieweb-os
description: Deploy, update, and debug applications on an opensource-server cluster such as os.mieweb.org or os.bionanomics.org. Use when a user points to a cluster homepage for hosting, asks to manage containers or port proxies through the Manager MCP, or wants deployments from GitHub Actions or an AI agent.
---

# Deploy to an MIE OpenSource cluster

## Connect

For os.mieweb.org, run these commands from any directory with Node.js 22.18 or newer:

```sh
npx mieweb login
npx mieweb whoami
```

If `command -v mieweb` finds the installed CLI, use `mieweb login` and `mieweb whoami`. Sign-in opens the browser and saves a credential for that Manager on this machine. If you already have an authenticated MCP connection, start with `get_session`.

For another cluster, open its homepage and verify the **Manager** link. Configure [the alternate Manager](references/manager.md#choose-another-manager) before signing in. The Manager origin, site ID and app domain can differ.

Connect to `<manager>/mcp` over Streamable HTTP using the Manager's Bearer key from the client's secret store. Call `get_session` to verify the account and `list_sites` to choose the site. The [connection check](scripts/check_manager.py) can use a saved CLI login directly. For MIE, run it from the skill directory:

```sh
uv run --script scripts/check_manager.py https://manager.os.mieweb.org --cli-login
```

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
