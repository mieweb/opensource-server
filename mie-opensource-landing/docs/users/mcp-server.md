# MCP Server

Use the MCP (Model Context Protocol) server to manage your containers from AI assistants such as Claude Code, GitHub Copilot in VS Code, or OpenCode.

Every Manager serves MCP at `{{ manager_url }}/mcp`, on the same domain as the web UI. There's nothing to install: point your client at that URL and sign in with your browser, or send an API key.

## Sign in with your browser (OAuth)

Add the server to your client:

=== "Claude Code"

    ```bash
    claude mcp add --transport http container-manager {{ manager_url }}/mcp
    ```

    Then run `/mcp` in Claude Code, select **container-manager** and choose **Authenticate**.

=== "VS Code"

    In `.vscode/mcp.json` (or **MCP: Open User Configuration** for every workspace):

    ```json
    {
      "servers": {
        "container-manager": {
          "type": "http",
          "url": "{{ manager_url }}/mcp"
        }
      }
    }
    ```

    Then start it from **MCP: List Servers**.

=== "OpenCode"

    In `opencode.json`. OpenCode doesn't use its client ID document unless you set it:

    ```json
    {
      "mcp": {
        "container-manager": {
          "type": "remote",
          "url": "{{ manager_url }}/mcp",
          "oauth": { "clientId": "https://opencode.ai/oauth/opencode/client.json" }
        }
      }
    }
    ```

    Then run `opencode mcp auth container-manager`.

The client opens your browser. Sign in as you normally do (password or your organization's single sign-on), check the application and the requested access on the consent page, and approve. The client stores and refreshes the token itself. You can revoke it under **Authorized apps** on the [API Keys](./creating-containers/api-keys.md) page.

The Manager is its own OAuth 2.1 authorization server:

| | |
|---|---|
| Discovery | `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` |
| Client registration | Client ID Metadata Documents only. Clients that support only dynamic registration (RFC 7591) can't sign in; [use an API key](#use-an-api-key) |
| Flow | Authorization code + PKCE (S256); access tokens last 1 hour, refresh tokens 30 days and rotate on use |
| Scope | `full_access` — the token acts as you, with your full permissions, like an API key |
| Machine access | `client_credentials` with a client created on the API keys page (see [OAuth Clients](./creating-containers/api-keys.md#oauth-clients-client-credentials)) |

Unauthenticated requests to `/mcp` get `401` with `WWW-Authenticate: Bearer resource_metadata="…"`, which is what starts the sign-in in MCP clients. The same token works at `/mcp` and `/api/v1`: the MCP server forwards it to the API on the same Manager.

## Use an API key

Clients without OAuth support, and scripts, can send an [API key](./creating-containers/api-keys.md) instead. It's forwarded to the API on every request, so you act under your own account and permissions:

=== "Claude Code"

    ```bash
    claude mcp add --transport http container-manager {{ manager_url }}/mcp \
      --header "Authorization: Bearer $MANAGER_API_KEY"
    ```

=== "VS Code"

    VS Code asks for the key once and stores it securely:

    ```json
    {
      "inputs": [
        { "type": "promptString", "id": "manager-api-key", "description": "Manager API key", "password": true }
      ],
      "servers": {
        "container-manager": {
          "type": "http",
          "url": "{{ manager_url }}/mcp",
          "headers": { "Authorization": "Bearer ${input:manager-api-key}" }
        }
      }
    }
    ```

=== "OpenCode"

    With the key in the `MANAGER_API_KEY` environment variable:

    ```json
    {
      "mcp": {
        "container-manager": {
          "type": "remote",
          "url": "{{ manager_url }}/mcp",
          "oauth": false,
          "headers": { "Authorization": "Bearer {env:MANAGER_API_KEY}" }
        }
      }
    }
    ```

## Verify the connection

=== "Claude Code"

    `claude mcp list` shows `container-manager` as connected.

=== "VS Code"

    **MCP: List Servers** shows `container-manager` as running.

=== "OpenCode"

    `opencode mcp list` shows `container-manager` as connected.

## Use it

Ask your AI assistant to interact with your containers using natural language. Example prompts:

- *"List all my containers"*
- *"Create a new Ubuntu container on site 1"*
- *"What's the status of job 42?"*
- *"Delete container 105 on site 1"*
- *"Show my API keys"*

The assistant translates your request into the appropriate API call and returns the result.

!!! note

    The MCP server inherits the permissions of your API key or OAuth sign-in. It can only perform actions your account is authorized for.

## How the server is hosted

The `opensource-mcp` package (installed automatically as a dependency of `opensource-server`) ships the MCP server with vendored Python dependencies at `/opt/opensource-server/manager-control-program` and runs it as the `opensource-mcp.service` systemd unit, listening on loopback (`127.0.0.1:8100`). The Manager reverse-proxies `/mcp` to it, providing the public hostname and TLS. It is enabled by default; admins can:

- change settings (e.g. `SERVER_PORT`) in the packaged config file `/etc/default/opensource-mcp`, then restart the service
- disable it entirely with `systemctl disable --now opensource-mcp.service` (and unset `MCP_SERVER_URL` for `container-creator.service` to remove the proxy route)
