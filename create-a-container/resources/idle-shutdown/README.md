# idle-shutdown

Domain logic for the idle shutdown epic ([#525](https://github.com/mieweb/opensource-server/issues/525)). There are no HTTP routes yet: `bin/idle-sweep.js` (run by the job-runner, queued hourly by `contrib/systemd/idle-sweep.timer`) calls `service.sweep()` / `service.enqueueSweep()`.

| File | Contents |
|------|----------|
| `service.js` | Idle rule (`evaluateIdle`, `lastActivityAt`), `sweep`, `enqueueSweep` |
| `repository.js` | Container/Job/Setting queries and the live-status snapshot |

Effective `idleTime` comes from `resources/resource-requests/service.js` (`getIdleTimeHours`). Stop/start bookkeeping lives on the `Container` model (`markStopped`, `markStarted`). See [Idle Shutdown](../../../mie-opensource-landing/docs/developers/idle-shutdown.md).
