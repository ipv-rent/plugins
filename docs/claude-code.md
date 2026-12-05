# ipv.rent from Claude Code

## Install

```bash
claude plugin marketplace add ipv-rent/plugins
claude plugin install proxies@ipv-rent
```

The plugin adds the hosted ipv.rent MCP server (`https://mcp.ipv.rent/mcp`) and skills:
`/proxies:setup`, `/proxies:proxy`, `/proxies:use-proxy`, `/proxies:geo-check`,
`/proxies:unblock`, `/proxies:antidetect`.

## Sign in

1. Create an API key at https://app.ipv.rent/profile (sign up at https://app.ipv.rent/register
   first). Permissions:
   - `catalog:read` - products and prices;
   - `billing:read` and `packages:read` - balance, packages and connection strings;
   - `packages:write` - purchases.
2. In Claude Code run `/mcp`, select `ipvrent`, choose Authenticate.
3. On the ipv.rent sign-in page paste the key and press Connect.

The key is entered on the ipv.rent page only, never in the chat. Permissions of a key cannot be
changed; for a different set create a new key and sign in again.

## What you can ask

- "What proxies do you have and what do they cost?"
- "Get me a residential proxy in Germany."
- "I need 3 ISP proxies in the US for a month for my accounts."
- "Buy 5 GB of residential traffic." - the agent shows the price and waits for your yes.
- "Run my Playwright script through a residential IP in France."
- "Open a Chrome through a proxy in Brazil for Playwriter." - needs the local helper, see below.
- "Show me how my pricing page looks from Brazil and Germany."

## Local helper

Tools that act on your computer: a separate Chrome through a proxy (Playwriter), fetching pages
through a proxy, comparing a page across countries. Node.js 20+:

```bash
export IPVRENT_API_KEY="<API key>"
claude mcp add ipvrent-local -- npx -y --package=github:ipv-rent/plugins#v0.2.0 ipvrent-mcp
```

Browsers: see [Browsers through an ipv.rent proxy](browser-proxy.md).

## What a proxy changes

A residential or ISP IP in the right country shows a site the way local users see it: prices,
language, search results and ads. A proxy changes only the IP address: it does not solve CAPTCHAs or
change the browser fingerprint.
