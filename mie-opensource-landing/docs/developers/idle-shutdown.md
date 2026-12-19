# Idle Shutdown

Design reference for the idle container shutdown epic ([#525](https://github.com/mieweb/opensource-server/issues/525)): stop containers nobody has reached through the proxy for a while, notify owners, and start them again when a request arrives.

## Stages

| Issue | Scope | Status |
|-------|-------|--------|
| [#526](https://github.com/mieweb/opensource-server/issues/526) | `idleTime` resource request | Implemented |
| [#527](https://github.com/mieweb/opensource-server/issues/527) | Periodic sweep job stops idle containers | Planned |
| [#528](https://github.com/mieweb/opensource-server/issues/528) | Owner digest email + bell notification, unsubscribe | Planned |
| [#529](https://github.com/mieweb/opensource-server/issues/529) | Wake-on-request API, hooked into the nginx agent | Planned |
| [#530](https://github.com/mieweb/opensource-server/issues/530) | Container start/stop API and UI buttons | Planned |
| [#531](https://github.com/mieweb/opensource-server/issues/531) | "Please wait" interstitial while a container starts | Planned |

## Flow

```mermaid
flowchart TD
    req[Client request] --> proxy[nginx proxy]
    proxy -->|accounting, at most every 10 min| access["POST /services/:id/last-access<br/>Service.lastAccessedAt"]
    proxy -->|container stopped for idle| wake["Wake API (#529)"]
    wake --> start[provider.startLxc]
    proxy -->|HTML client while starting| wait["Interstitial (#531)"]

    timer[systemd timer] --> job["Job: idle sweep (#527)"]
    job --> idle{"idle longer than<br/>getIdleTimeHours()?"}
    idle -->|yes| stop["provider.stopLxc<br/>stoppedReason = idle"]
    idle -->|no / idleTime = 0| skip[skip]
    stop --> notify["Digest + bell (#528)"]

    classDef done fill:#d1fae5,stroke:#059669;
    classDef planned fill:#f3f4f6,stroke:#6b7280,stroke-dasharray:4;
    class access,start done;
    class wake,wait,job,stop,notify planned;
```

## Idle Rule

A running container is idle when:

```
now - (max(service.lastAccessedAt) ?? container.createdAt) > idleTime hours
```

- `idleTime = 0` exempts the container.
- A container younger than its `idleTime` is never stopped, even if never accessed.
- Only proxied HTTP and TCP/UDP traffic counts. SSH, direct-IP, SRV-only and service-less containers look idle; owners request `idleTime = 0`.
- HTTP activity includes traffic to [public paths](../users/consuming-auth.md#authentication-exceptions), even on a service that otherwise requires sign-in. Regular health checks can keep a container active. Requests redirected to sign-in never reach the application and do not count.

## Building Blocks

| Piece | Location | Used by |
|-------|----------|---------|
| `idleTime` default (72 h) | `RESOURCE_DEFAULTS` in `create-a-container/models/resourcerequest.js` | All stages |
| Per-type review/apply rules | `RESOURCE_POLICIES` in `create-a-container/resources/resource-requests/service.js` | #526 |
| Effective `idleTime` for a container | `getIdleTimeHours(container)` in the same service | #527 |
| "Never stop" sentinel | `IDLE_TIME_NEVER` (`0`) in the same service; client mirror in `client/src/lib/resources.ts` | #527, UI |
| Last proxied access | `Service.lastAccessedAt`, set by `resources/services` | #527 |
| Start/stop | `startLxc` / `stopLxc` on the Proxmox, Docker and dummy providers in `create-a-container/utils/` | #527, #529, #530 |

`idleTime` approval is inverted relative to capacity types: 1–72 hours auto-approves, while longer values and `0` need admin review. It is not a hypervisor setting, so approval enqueues no `reconfigure-container.js` job and does not require a provisioned container. See [Containers — Resource Requests](../admins/core-concepts/containers.md#resource-requests) for the full approval table.

## Planned State

#527 adds `stoppedReason` (`idle` | `manual` | null), `stoppedAt`, and `stoppedBy` to `Container`, cleared on start. Wake (#529) only starts containers with `stoppedReason = idle`; manual stops (#530) set `manual`. Update [Database Schema](database-schema.md) when that migration lands.
