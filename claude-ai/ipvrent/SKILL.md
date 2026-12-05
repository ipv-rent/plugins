---
name: ipvrent
description: Work with ipv.rent proxies through the ipv.rent connector - prices, balance and packages, buying a package after confirmation, connection strings in a country, IP rotation, and wiring a proxy into Playwright, Playwright MCP or Playwriter. Use when the user asks for a proxy, an IP in a country, proxy prices or balance, or how to route a script or browser through ipv.rent.
---

# ipv.rent

Tools come from the ipv.rent connector at `https://mcp.ipv.rent/mcp` (Settings - Connectors - Add
custom connector). The first use opens the ipv.rent sign-in page, where the user pastes an API key
from https://app.ipv.rent/profile. Never ask for the key in the chat.

## Which tool

| Request | Tool |
|---|---|
| Products, prices, countries | `ipvrent_catalog` |
| Exact price of a purchase | `ipvrent_quote` |
| Balance, packages, traffic left | `ipvrent_account` |
| Buy a package | `ipvrent_provision` - charges the balance, see below |
| Connection strings in a country | `ipvrent_connection` |
| Proxy settings for Playwright / Playwright MCP | `ipvrent_playwright_proxy` |
| New exit IP for a sticky connection | `ipvrent_rotate` with its `rotation_url` |

## Rules

- Reuse an existing package when it fits: residential with traffic left serves any country; an
  ISP, datacenter IPv4 or mobile package serves only its own country, with its own fixed addresses.
- Choosing a product: `residential` - changing IPs in any country, per GB (scraping, geo-testing);
  `isp` - dedicated home-provider addresses for the whole term (accounts, long sessions);
  `ipv4` - dedicated datacenter addresses, the cheapest; `mobile` - a carrier IP that changes by
  link.
- Fixed addresses (ISP, IPv4, mobile) are bought by `country`, `operator` (location), `period` and
  `quantity`, taken from `ipvrent_catalog` with the product; one purchase is one package.
- Buying: `ipvrent_quote` first, show product, volume or period and price, wait for an explicit
  yes, then `ipvrent_provision` with a new `idempotency_key` (a UUID). After an error or timeout,
  retry with the same key: the purchase happens at most once.
- `ipvrent_connection`: `country` is ISO alpha-2 (`us`, `de`, `br`); `mode: "sticky"` keeps one
  exit IP, `mode: "rotating"` changes it per connection. For ISP, IPv4 and mobile it returns the
  package's own addresses; `mode`, `state`, `city`, `asn` do not apply. Return `url` and
  `rotation_url`.
- `insufficient_scope`: the key lacks the named permission. Permissions cannot be changed on an
  existing key; the user creates a new key with it and reconnects. Connection strings need
  `packages:read`, purchases need `packages:write`.
- "Unauthorized": the session ended or the key was removed; the user reconnects the connector.

## Using the proxy

- Code: `curl -x <url>`, `requests` / `httpx` `proxies`, `undici` `ProxyAgent`; the `snippets`
  field of `ipvrent_connection` has them ready.
- Playwright: `chromium.launch(playwright_launch_option)`.
- Playwright MCP: save `playwright_mcp_config_file` from `ipvrent_playwright_proxy` as a file only
  the user can read and start it with `--config <file>`. Never the password in `--proxy-server`.
- Playwriter: needs the local ipv.rent helper on the user's computer
  (`npx -y --package=github:ipv-rent/plugins#v0.2.1 ipvrent-mcp`, key in `IPVRENT_API_KEY`). Its
  `ipvrent_browser_proxy` opens a separate Chrome through the proxy; attach Playwriter with
  `session_new` and `direct: "<cdp_websocket>"`.

The connector does not fetch web pages. A proxy changes the IP; it does not solve CAPTCHAs.

Lawful use only: geo-testing, QA, ad verification, scraping within a site's terms.
