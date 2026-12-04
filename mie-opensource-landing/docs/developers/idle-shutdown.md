# Idle Shutdown

Design reference for the idle container shutdown epic ([#525](https://github.com/mieweb/opensource-server/issues/525)): stop containers nobody has reached through the proxy for a while, notify owners, and start them again when a request arrives.

## Stages

| Issue | Scope | Status |
|-------|-------|--------|
| [#526](https://github.com/mieweb/opensource-server/issues/526) | `idleTime` resource request | Implemented |
| [#527](https://github.com/mieweb/opensource-server/issues/527) | Periodic sweep job stops idle containers | Implemented |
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

    timer["idle-sweep.timer (hourly)"] -->|"idle-sweep.js --enqueue"| job["Job: bin/idle-sweep.js"]
    job --> running{running?}
    running -->|no| skip[skip]
    running -->|yes| idle{"idle longer than<br/>getIdleTimeHours()?"}
    idle -->|no / idleTime = 0| skip
    idle -->|"yes, setting off or --dry-run"| report[report only]
    idle -->|yes| stop["provider.stopLxc<br/>markStopped(idle, system)"]
    stop --> notify["Digest + bell (#528)"]

    classDef done fill:#d1fae5,stroke:#059669;
    classDef planned fill:#f3f4f6,stroke:#6b7280,stroke-dasharray:4;
    class access,start,timer,job,running,idle,report,stop done;
    class wake,wait,notify planned;
```

## Idle Rule

A running container is idle when:

```
now - max(container.createdAt, container.startedAt, service.lastAccessedAt...) > idleTime hours
```

- `idleTime = 0` exempts the container.
- Creation grace: a container younger than its `idleTime` is never stopped, even if never accessed.
- Start grace: every manager start (`markStarted()`, which sets `startedAt`) gives a full `idleTime` window, so a restarted SSH-only container is not stopped on the next sweep.
- Only proxied HTTP and TCP/UDP traffic counts. SSH, direct-IP, SRV-only and service-less containers look idle; owners request `idleTime = 0`.

## Sweep

`bin/idle-sweep.js` is a thin CLI over `resources/idle-shutdown/service.js`.

| Command | Effect |
|---------|--------|
| `node bin/idle-sweep.js` | Sweep now (what the job-runner runs) |
| `node bin/idle-sweep.js --dry-run` | Report without stopping |
| `node bin/idle-sweep.js --enqueue [--dry-run]` | Insert a `Job` unless a sweep is already pending/running (what `idle-sweep.service` runs) |

- Running state comes from one `clusterResources('lxc')` snapshot per node (`utils/container-status.js`); non-running containers are skipped.
- Stops use `stopLxc` + `waitForTask` (60 s timeout). A failure is recorded and the sweep moves on; any failure exits 1 so the job shows as failed.
- Until the `idle_shutdown_enabled` setting is `true` (**Settings → Idle shutdown**), every sweep is report-only.
- Output lists each container as `STOPPED` / `WOULD STOP` / `FAILED` / `SKIPPED` with a reason, then per-owner lines. `sweep()` returns the same data with `byOwner` for #528 to notify from.
- Dev: `DummyApi.clusterResources` reports a container as stopped when `stoppedAt` is set, so repeated sweeps behave like production.

## Building Blocks

| Piece | Location | Used by |
|-------|----------|---------|
| `idleTime` default (72 h) | `RESOURCE_DEFAULTS` in `create-a-container/models/resourcerequest.js` | All stages |
| Per-type review/apply rules | `RESOURCE_POLICIES` in `create-a-container/resources/resource-requests/service.js` | #526 |
| Effective `idleTime` for a container | `getIdleTimeHours(container)` in the same service | #527 |
| "Never stop" sentinel | `IDLE_TIME_NEVER` (`0`) in the same service; client mirror in `client/src/lib/resources.ts` | #527, UI |
| Last proxied access | `Service.lastAccessedAt`, set by `resources/services` | #527 |
| Start/stop | `startLxc` / `stopLxc` on the Proxmox, Docker and dummy providers in `create-a-container/utils/` | #527, #529, #530 |
| Stop/start bookkeeping | `Container.markStopped(reason, by)` / `markStarted()`, `Container.STOP_REASONS` | #527, #529, #530 |
| Idle rule + sweep | `evaluateIdle`, `sweep`, `enqueueSweep` in `create-a-container/resources/idle-shutdown/service.js` | #527, #528 |
| Kill switch | `Setting.isIdleShutdownEnabled()` (`idle_shutdown_enabled`) | #527 |
| Schedule | `contrib/systemd/idle-sweep.{service,timer}` | #527 |

`idleTime` approval is inverted relative to capacity types: 1–72 hours auto-approves, while longer values and `0` need admin review. It is not a hypervisor setting, so approval enqueues no `reconfigure-container.js` job and does not require a provisioned container. See [Containers — Resource Requests](../admins/core-concepts/containers.md#resource-requests) for the full approval table.

## Stop State

`Container.stoppedReason` (`idle` | `manual` | null), `stoppedAt` and `stoppedBy` record a manager stop; `markStarted()` clears them and sets `startedAt`. `create-container.js` and `reconfigure-container.js` call `markStarted()` after starting. Wake (#529) must only start `stoppedReason = idle`; manual stops (#530) set `manual`. See [Database Schema](database-schema.md#container).
