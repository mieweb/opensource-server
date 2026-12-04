
# System Settings

Admin-only system-wide configuration. Access via **Settings** in the admin sidebar.

![Settings Page](../assets/img/screenshots/settings-page.png)

## Email (SMTP)

Configure SMTP for password resets and system notifications.

- **SMTP URL**: `smtp[s]://[[user][:pass]@]<host>[:port]`
- **No-Reply Email**: "From" address for system emails (e.g., `noreply@example.com`)

When configured, users can reset passwords via "Forgot your password?" on the login page (reset link valid for 1 hour).

!!! warning
    Without SMTP, password resets require manual admin intervention.

## Announcement Banner

Display a one-line announcement to all users at the top of the app — useful for deployment-specific notices like linking to a companion app hosted in the same environment.

- **Banner message**: plain text, with optional links using `[text](url)` syntax, e.g. `Try [Ozwell Studio](https://ozwell-studio.example.org).`
- Stored per deployment in the database; no redeploy or restart needed.
- Leave empty to hide the banner.

## Idle Shutdown

**Stop idle containers** (off by default). The `idle-sweep.timer` queues a sweep job every hour; while this is off the job only reports which containers it *would* stop. Review a few sweep jobs under **Jobs** before turning it on. See [Containers — Idle Shutdown](core-concepts/containers.md#idle-shutdown).

## Authentication

The Manager authenticates users with internal username/password by default. To delegate authentication (and MFA) to an external identity provider, configure single sign-on — see [OIDC Single Sign-On](oidc.md). When OIDC is enabled, internal password login and self-registration are disabled.

!!! note "Push Notification 2FA removed"
    Earlier releases offered push-notification two-factor authentication via the MieWeb Auth App. That feature has been removed in favor of delegating MFA to an OIDC identity provider.

## Access Control

Requires membership in a group with admin privileges (typically `sysadmins`). See [Users & Groups](core-concepts/users-and-groups.md).
