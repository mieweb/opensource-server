# Guest Exec

`mieweb exec` lets a container owner or a Manager admin run a command in a running Proxmox container. Manager connects through the node's `termproxy` console and uses `sudo` to start the command as the signed-in caller's Linux account. The guest needs no SSH access.

```sh
mieweb login
mieweb exec --site 1 --container 42 -- id -un
mieweb exec --site 1 --container 42 -- sudo -n apt-get update
```

`--container` is the Manager container ID, not the Proxmox VMID. Each word after `--` is passed as one argument, without shell interpretation. Call `sh -c` explicitly for shell syntax. Commands run as your guest account, not root, so root work such as installing packages needs an explicit `sudo -n`.

## Requirements

| Requirement | Detail |
| --- | --- |
| Node type | Proxmox only. Docker and dummy nodes return `exec_unavailable`. |
| Console mode | The container's `cmode` must be `shell`. Manager sets it on new containers (see below). |
| Node credentials | `VM.Audit`, `VM.Console` and `VM.Config.Options` on the container. `root@pam` (see [Nodes](core-concepts/nodes.md#authentication)) has them; API tokens work too. |
| Guest account | The guest must resolve the caller's exact Manager username to a non-root Linux account. The guest's numeric UID may differ from the Manager UID. This also applies to admins running commands in someone else's container and to the owner of a Manager API key. |
| Guest tools | POSIX `sh` and standard POSIX utilities, plus `sudo` and `setsid` (any implementation). Images without a shell (distroless) are unsupported. |

If the guest account is missing, has a different name, resolves to UID 0, or `sudo` refuses the switch, Manager returns `guest_user_unavailable` before running the command. Check the guest's local account, directory service, and sudo configuration. A guest missing `sudo`, `setsid`, `id`, or `cat` returns `exec_unavailable`.

`sudo` and `setsid` are the only tools beyond POSIX. POSIX has no utility for switching users, and `setsid` keeps the command off the root console. Manager calls `setsid` with no options, so the util-linux and BusyBox versions both work.

For a command that previously depended on implicit root, request elevation explicitly, for example `mieweb exec --site 1 --container 42 -- sudo -n apt-get update`. The guest's sudo policy must allow that command without a password prompt. The supplied base image grants passwordless sudo to members of `ldapusers`.

## Console mode

With `cmode: shell`, the Proxmox console of a container is a root shell without a login prompt. Manager sets it when it creates a container and when it reconfigures one.

Proxmox applies a `cmode` change to a running container only after it restarts. For containers created before this feature, the first `mieweb exec` sets `cmode: shell` and fails with `exec_restart_required`. Restart the container once, then run the command again.

!!! warning
    Any Proxmox user with `VM.Console` on the container gets a root shell from the Proxmox web console without logging in.

## Behavior

| Item | Behavior |
| --- | --- |
| User | The caller's matching guest account, in `/`, with stdin from `/dev/null` and no controlling terminal |
| Time limit | 30 seconds, after which the command receives SIGTERM, then SIGKILL one second later if it is still running (`exec_timeout`). A command elevated with `sudo` gets the SIGTERM through `sudo`. |
| Output | First 64 KiB of stdout and stderr each, reported separately with truncation flags |
| Exit status | Returned as-is. A nonzero exit is still HTTP 200. Killed by a signal: 128 + signal number. |
| Arguments | At most 128 arguments and 16 KiB in total, no NUL bytes |
| Background processes | When the command returns, plain `&` jobs receive SIGHUP. Processes started with `setsid`, `nohup` or a service manager keep running. Their stdout and stderr stay attached to the command's capture files, which are deleted after the exec but keep using disk while written to, so redirect a long-running process's output (for example `nohup app >/var/log/app.log 2>&1 &`) or start it with a service manager. |
| Concurrency | One command per container at a time, across all Manager processes (`exec_busy`). If the outcome is unknown (the connection dropped after the command was sent), or the Manager process died, the container stays busy until the claim expires after 150 seconds. |
| Audit | Manager logs the caller's Manager UID, the effective guest identity for a completed command, the container, timing, and outcome. Arguments and output are not logged. |

If the connection drops after the command was sent, the result is `exec_outcome_unknown`. Check the container's state before running a command that changes state again.

## Shared console session

Proxmox runs one console session per container, shared by every console connection. If someone has the container's Proxmox web console open while a command runs, they see the session and their typing reaches it. Keep the web console closed while using `mieweb exec`.
