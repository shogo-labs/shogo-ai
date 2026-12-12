---
sidebar_position: 6
title: MCP server
slug: /features/mcp-server
---

# MCP server

Shogo serves a [Model Context Protocol](https://modelcontextprotocol.io) server at
`/api/mcp`, so an editor that speaks MCP can work your Shogo workspace without
leaving the editor: Claude Code, Cursor, VS Code, Claude Desktop (through the
`mcp-remote` bridge), or any other client that supports streamable HTTP.

The server acts **as you** inside the workspace your API key was minted for, with
exactly your permissions. A viewer can read channels and cards; a member can post,
move cards and ask agents; someone who cannot see a private channel gets the same
"not found" a browser session gets.

## Getting a key

1. Open Shogo → **Settings → Devices & API keys**.
2. Expand **Manual API keys** and press **Create Key**.
3. Copy the key — it is shown once and stored only as a hash.

The same screen has a **Connect an MCP client** panel with the server URL, ready-made
configs for each client, and the key filled in when you have just created it.

Each key belongs to one workspace. To work two workspaces, mint one key in each and
register the server twice (as `shogo` and `shogo-other`, say).

## Client configs

### Claude Code

```bash
claude mcp add --transport http shogo https://shogo.ai/api/mcp \
  --header "Authorization: Bearer shogo_sk_…"
```

On a desktop, the server URL is that install's own API origin
(`http://localhost:8002/api/mcp` by default) and a key minted there works against it.

### Cursor / VS Code

`mcp.json` (Cursor: `~/.cursor/mcp.json`; VS Code: `.vscode/mcp.json` in the project,
or the user-level equivalent):

```json
{
  "servers": {
    "shogo": {
      "type": "http",
      "url": "https://shogo.ai/api/mcp",
      "headers": { "Authorization": "Bearer shogo_sk_…" }
    }
  }
}
```

### Claude Desktop

Claude Desktop starts local (stdio) servers only, so it reaches the HTTP endpoint
through `mcp-remote`. Add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "shogo": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://shogo.ai/api/mcp",
        "--header",
        "Authorization: Bearer shogo_sk_…"
      ]
    }
  }
}
```

## Tools

| Tool | Does |
|---|---|
| `list_projects` | Projects in the workspace: id, name, description, tech stack |
| `ask_agent` | Send a message to a project agent (`project`) or the workspace agent; waits for the reply unless `wait: false` |
| `get_agent_reply` | Poll the `run_id` an `ask_agent` `wait: false` returned |
| `list_channels` | Team-chat channels you can see |
| `read_channel` | Recent messages in a channel, or one thread (`thread_id`) |
| `post_message` | Post to a channel or thread as you. Mentioning an agent (`@Name`) wakes it |
| `search_messages` | Search channel messages you can see |
| `list_cards` | Open cards, filtered by board, channel, column category, assignee or text |
| `get_card` | One card in full: fields, column, links, recent thread, events |
| `create_card` | Create a card (title, description, priority, fields, agent assignee) |
| `update_card` | Change fields, move to a column, or comment — combine them in one call |

`ask_agent` is the interesting one: it calls the same path the app's own project
chat calls, so the conversation shows up in that project's chat list as if you had
typed it, the reply streams into Shogo, and any work the agent starts is visible in
the app. Use `wait: false` for long jobs and poll `get_agent_reply` with the `run_id`.
A waiting `ask_agent` holds the HTTP connection, which the server keeps alive while
the agent works; a turn longer than `timeout_ms` (5 minutes by default, 20 maximum)
returns as a tool error, so for anything open-ended start it with `wait: false`.

Card and channel results are compact JSON: a key like `SHO-42` (not internal ids),
the column name, the assignee, and a link into the app.

Delete and archive are deliberately not exposed, and neither are workspace
administrative actions.

## Security

- The credential is a workspace API key sent as `Authorization: Bearer shogo_sk_…`.
  Nothing else authenticates this endpoint: a browser cookie, a runtime token or an
  app-install token is refused with `401` and `WWW-Authenticate: Bearer`.
- A key is scoped to one workspace. It cannot read, post or call anything in another
  workspace — a project, channel or card there answers "not found".
- Everything a key does is attributed to **you**, the person who minted it: card
  events name you, messages are posted as you, and an agent you ask works with your
  permissions.
- **Revoke the key** in Settings → Devices & API keys to cut access immediately. A
  key's permissions are yours, so treat it like a password: keep it out of shared
  configs and repositories.

OAuth sign-in (for clients that cannot send a static header, such as claude.ai web)
is not supported yet.
