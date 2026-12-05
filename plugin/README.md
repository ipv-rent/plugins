# ipv.rent Proxies

Residential, ISP, datacenter IPv4 and mobile proxies from [ipv.rent](https://ipv.rent) for your agent.

The plugin connects the hosted ipv.rent MCP server (`https://mcp.ipv.rent/mcp`). You sign in once
with an ipv.rent API key on the ipv.rent sign-in page; the key never goes into a file.

What the agent can do:

- show the catalog and quote a purchase before anything is charged;
- show your balance and packages: traffic left, addresses, expiry dates;
- buy a package from your balance after you confirm the price;
- give connection strings and Playwright proxy settings for a package;
- rotate the IP of a package that supports rotation.

Skills:

- `setup` - connect the server and sign in;
- `proxy` - pick a product and country, quote, buy and connect;
- `use-proxy` - use a connection in code, Playwright, Playwright MCP or Playwriter;
- `geo-check` - check how a page answers from several countries;
- `unblock` - diagnose a 403, challenge, geo block or 429 and retry through a residential IP;
- `antidetect` - put proxies into antidetect browser profiles (AdsPower, Dolphin Anty, GoLogin and others).

The API key sets what the agent can do: `packages:read` views packages and creates connections,
`packages:write` can also buy. To disconnect, revoke the key in the dashboard.

Documentation: https://docs.ipv.rent/ai-agents/ - support: support@ipv.rent - privacy:
https://ipv.rent/privacy/
