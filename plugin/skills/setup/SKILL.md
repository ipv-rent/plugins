---
name: setup
description: Connect ipv.rent - sign in to the hosted MCP server with an ipv.rent API key, pick the key permissions, or add the local helper. Use when the ipvrent tools are missing, ask for sign-in, or answer "unauthorized", "no API key" or "insufficient_scope".
---

# Connect ipv.rent

The plugin connects to the hosted server `https://mcp.ipv.rent/mcp`. Sign-in is a one-time step:
the person pastes an ipv.rent API key on the ipv.rent sign-in page, and the client keeps the session.

## 1. API key

1. No account: sign up at https://app.ipv.rent/register and confirm the email.
2. Create a key at https://app.ipv.rent/profile (API keys). The secret is shown once.
3. Pick permissions for what the person wants the agent to do. They cannot be changed later; a
   different set means a new key.

| Permission | Tools it enables |
|---|---|
| `catalog:read` | `ipvrent_catalog`, `ipvrent_quote` |
| `billing:read` | balance in `ipvrent_account` |
| `packages:read` | packages in `ipvrent_account`, `ipvrent_connection`, `ipvrent_playwright_proxy`, `ipvrent_browser_proxy` with `package_id` |
| `packages:write` | `ipvrent_provision` (buys with the balance) |

Connection strings need only `packages:read`. Purchases need `packages:write`: to keep an agent
from buying, give it a key without `packages:write`.

## 2. Sign in

- **Claude Code:** run `/mcp`, select `ipvrent`, choose Authenticate. A browser opens the ipv.rent
  sign-in page; paste the key and press Connect.
- **claude.ai / Claude Desktop:** Settings - Connectors - Add custom connector, URL
  `https://mcp.ipv.rent/mcp`, then Connect.
- **ChatGPT:** Settings - Apps - Advanced settings - developer mode, create an app with URL
  `https://mcp.ipv.rent/mcp` and OAuth authentication.
- **Grok Build (formerly Cursor):** add `"ipvrent": { "url": "https://mcp.ipv.rent/mcp" }` under `mcpServers` in
  `~/.cursor/mcp.json`, then Connect next to it in Settings - MCP.
- **Clients with static headers only:** URL `https://mcp.ipv.rent/mcp`, header
  `Authorization: Bearer <API key>`.

Removing the key in the ipv.rent account cuts access: tool calls fail at once, and within an hour
the client asks to sign in again.

## 3. Check

Call `ipvrent_account`. It returns the balance and the packages. "Unauthorized" means the session
ended or the key was removed: sign in again. `insufficient_scope` names the missing permission:
create a key with it and sign in with that key.

## Local helper (optional)

Runs on the person's computer and adds tools that act there: `ipvrent_browser_proxy` (Chrome
through a proxy for Playwriter, Playwright and Playwright MCP), `ipvrent_fetch_via_proxy`,
`ipvrent_geo_compare`, `ipvrent_ipinfo`. Needs Node.js 20+.

```bash
export IPVRENT_API_KEY="YOUR_API_KEY"      # in the shell profile, before starting Claude Code
claude mcp add ipvrent-local -- npx -y --package=github:ipv-rent/plugins#v0.2.0 ipvrent-mcp
```

Never ask the person to paste the API key into the chat. It goes into the sign-in page or their
environment only.
