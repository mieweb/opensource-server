
# Containers

Containers are LXC instances running on Proxmox nodes. For creating and managing containers, see the [Web GUI Guide](../../users/creating-containers/web-gui.md) or [Command Line Guide](../../users/creating-containers/command-line.md).

## LDAP Authentication

Users in the **ldapusers** group can SSH into any container using their cluster credentials. Group memberships and password changes propagate automatically.

## Container States

| State | Description |
|-------|-------------|
| **Running** | Active and accessible via SSH/web |
| **Stopped** | Stopped but not deleted |
| **Creating** | Being provisioned |
| **Failed** | Creation or startup failed |

## Ownership Transfer

Admins can hand a container to another active user from the container's edit page (**Ownership** → **Transfer**), e.g. when the owner leaves the organization.

| Moves to the new owner | Not changed |
|---|---|
| Container record and Proxmox owner tag | Running container (no restart) |
| Approved/pending resource requests | Volume data (host paths are fixed at creation) |
| | Other collaborators |

The new owner's sharing grant, if any, is removed. The previous owner loses access unless the new owner shares it back. API (admin only): `PUT /api/v1/sites/{siteId}/containers/{id}` with `{ "username": "<new owner>" }`.

## Resource Requests

Owners change a container's resources from its **Resources** card; admins review pending requests under **Resource Requests**. Admin requests are always auto-approved.

| Type | Unit | Default | Auto-approved for non-admins | Applied by |
|------|------|---------|------------------------------|------------|
| `memory` | MB | 8192 | ≤ default | Reconfigure job |
| `swap` | MB | 0 | ≤ default | Reconfigure job |
| `cpus` | count | 4 | ≤ default | Reconfigure job |
| `rootfs` | GB | 50 | ≤ default | Reconfigure job |
| `idleTime` | hours | 72 | 1–72 (`0` = never and > 72 need review) | [Idle shutdown](../../developers/idle-shutdown.md) |

Approving a reconfigure-job type requires a provisioned container. `idleTime` can be approved before the container exists. Idle time counts only traffic through the proxy, so SSH-only or direct-IP containers look idle; request `idleTime = 0` for those.

API: `/api/v1/resource-requests` (see the OpenAPI spec at `/api/v1/openapi.json`).

## Idle Shutdown

Every hour `idle-sweep.timer` queues a **Jobs** entry running `bin/idle-sweep.js`, which stops running containers with no proxied traffic, manager start or creation within their `idleTime` (see [Resource Requests](#resource-requests)). Stops are recorded on the container (`stoppedReason = idle`); failures are logged in the job and skipped.

The sweep only reports until **Settings → Idle shutdown → Stop idle containers** is enabled ([Settings](../settings.md#idle-shutdown)).

```bash
cd /opt/opensource-server/create-a-container
set -a; . /etc/default/container-creator; set +a   # DB settings, as the units load them
node bin/idle-sweep.js --dry-run     # report now, stop nothing
node bin/idle-sweep.js --enqueue     # queue a sweep job (what the timer runs)
systemctl list-timers idle-sweep.timer
```

## Volumes

Containers can attach persistent **[volumes](volumes.md)** — bind-mount
directories whose data survives delete + recreate on the same hostname. Each
volume has a name, a guest mount path, and a read-only or read-write mode. A
container has only the volumes its creator attaches; nothing is mounted by
default. See [Volumes](volumes.md) for the shared-storage requirement and backup
caveats.

## Service Exposure

Users can expose HTTP services from containers using [external domains](external-domains.md). Services are automatically configured with SSL/TLS certificates, reverse proxy routing, and DNS records.

HTTP services can optionally require authentication via the **Require auth** checkbox. When enabled, NGINX authenticates requests against the domain's [oauth2-proxy server](external-domains.md#authentication) before proxying. Authenticated requests include identity headers (`X-User`, `X-Preferred-Username`, `X-Email`, `X-Groups`) forwarded to the backend — see [Adding Authentication](../../users/consuming-auth.md) for how apps consume them. See [External Domains — Authentication](external-domains.md#authentication) for configuration details.

