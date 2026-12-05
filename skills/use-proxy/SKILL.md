---
name: use-proxy
description: Route the current task through an ipv.rent proxy - the user's code, a shell command, Playwright, Playwright MCP or Playwriter. Use when a connection string exists or the user wants a browser or script to go out through a proxy.
---

# Use the proxy in the task

Pick the path that matches the work. Get a package and country first with the `proxy` skill.

## Code and shell

`ipvrent_connection` returns `snippets` for the first connection:

- shell: `curl -x <url> https://api.ipify.org`, or `HTTPS_PROXY=<url>` for the command;
- python: `requests` / `httpx` with the `proxies` mapping;
- node: `undici` `ProxyAgent`;
- scrapy: `Request(url, meta={"proxy": <url>})`.

Run these on the user's machine with the user's tools. Check the exit IP with
`curl -x <url> https://api.ipify.org`.

## Playwright (library)

`ipvrent_playwright_proxy` with `package_id` and `country`:

```js
const browser = await chromium.launch(playwright_launch_option);   // { proxy: { server, username, password } }
```

## Playwright MCP

Save `playwright_mcp_config_file` from `ipvrent_playwright_proxy` as a JSON file only the user can
read, and start Playwright MCP with it:

```bash
chmod 600 playwright-proxy.json
npx @playwright/mcp@latest --config playwright-proxy.json
```

Never put the password in `--proxy-server`: other users of the computer can read command lines.
With the local helper there is no password at all: `ipvrent_browser_proxy`, then Playwright MCP with
`--cdp-endpoint <browser.cdp_http>`. A running Playwright MCP keeps its proxy until restarted.

## Playwriter

Chrome does not take proxy credentials on the command line, so Playwriter goes through the local
helper (see the `setup` skill): `ipvrent_browser_proxy` starts a proxy without credentials on
`127.0.0.1` that forwards to ipv.rent, and opens a separate Chrome window with a fresh profile that
uses it. The everyday Chrome profile is not touched.

1. `ipvrent_browser_proxy` with `package_id` and `country` (or `proxy_url`).
2. Attach Playwriter to that window, one of:
   - **direct CDP:** Playwriter MCP `session_new` with `direct: "<browser.cdp_websocket>"`, or
     CLI `playwriter session new --direct <browser.cdp_websocket>`; then `execute` as usual;
   - **extension:** install the Playwriter extension in that window (pass `profile_dir` to keep
     it between runs) and click it on the tab. With Chromium or Chrome for Testing, pass
     `extension_dir` with the unpacked extension instead; Google Chrome ignores it.
3. Check: open `https://api.ipify.org` in that window - it shows the proxy's IP.
4. Finish with `ipvrent_browser_proxy_stop`. The temporary profile is deleted.

The same window serves Playwright (`chromium.connectOverCDP(<browser.cdp_http>)`) and Playwright MCP
(`--cdp-endpoint <browser.cdp_http>`). `launch_chrome: false` starts only the local proxy, for any
app that takes a proxy server without credentials.

## Limits

A residential or ISP IP in the right country shows a site the way local users see it: prices,
language, search results and ads. A proxy changes only the IP address: it does not solve CAPTCHAs or
change the browser fingerprint.

Lawful use only. No fraud, credential stuffing or evasion of bans for abuse.
