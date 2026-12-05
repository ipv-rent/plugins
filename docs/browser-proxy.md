# Browsers through an ipv.rent proxy

All three paths start from a package and a country. Ask the agent "get me a residential proxy in
Germany" or call `ipvrent_connection` / `ipvrent_playwright_proxy` with `package_id` and `country`.

## Playwright

`ipvrent_playwright_proxy` returns `playwright_launch_option`:

```js
import { chromium } from "playwright";

const browser = await chromium.launch({
  proxy: { server: "http://host:port", username: "user", password: "pass" },
});
```

## Playwright MCP

Save `playwright_mcp_config_file` from `ipvrent_playwright_proxy` as `playwright-proxy.json`, readable
only by you, and start Playwright MCP with it:

```bash
chmod 600 playwright-proxy.json
claude mcp add playwright -- npx @playwright/mcp@latest --config "$PWD/playwright-proxy.json"
```

Do not pass the password in `--proxy-server "http://user:pass@host:port"`: a command line is visible
to every user of the computer and stays in the MCP client's settings.

Without a password anywhere: start `ipvrent_browser_proxy` from the local helper (below) and give
Playwright MCP `--cdp-endpoint <browser.cdp_http>`.

The proxy is fixed when Playwright MCP starts. To change country, save a new file and restart it.

## Playwriter

Chrome takes `--proxy-server` without credentials only. The local ipv.rent helper bridges this: its
`ipvrent_browser_proxy` tool

1. starts a proxy without credentials on `127.0.0.1` (random port) that forwards to ipv.rent with
   your credentials; it accepts connections from this computer only;
2. opens a separate Chrome window with a fresh temporary profile that uses it, with remote
   debugging on `127.0.0.1` and WebRTC limited to the proxy.

Your everyday Chrome profile and its extensions are not touched.

Install the local helper (Node.js 20+):

```bash
export IPVRENT_API_KEY="<API key>"
claude mcp add ipvrent-local -- npx -y --package=github:ipv-rent/plugins#v0.2.1 ipvrent-mcp
```

### Direct CDP (any Chrome)

1. Ask: "open a Chrome through a proxy in Germany for Playwriter". The agent calls
   `ipvrent_browser_proxy` and gets `browser.cdp_websocket`.
2. Playwriter MCP: `session_new` with `direct: "ws://127.0.0.1:<port>/devtools/browser/<id>"`.
   Playwriter CLI: `playwriter session new --direct ws://127.0.0.1:<port>/devtools/browser/<id>`.
3. `execute` as usual. Every request of that window goes through the proxy.

### Playwriter extension

- Google Chrome: install the Playwriter extension from the Chrome Web Store in the window that
  `ipvrent_browser_proxy` opened. Pass `profile_dir` to keep the profile, and the extension, between
  runs.
- Chromium or Chrome for Testing: pass `extension_dir` with the unpacked extension; it is loaded
  at start. Google Chrome 137 and later ignore this option.

Click the extension on a tab to hand it to Playwriter. All tabs of the window use the proxy.

### Check and stop

- Open `https://api.ipify.org` in the window: it shows the proxy's IP.
- `ipvrent_browser_proxy_stop` closes the window, stops the local proxy and deletes the temporary
  profile. Ending the agent session does the same.

While they run, the local proxy and the window's debugging port accept connections from any program
on this computer, including programs of other users. On a shared computer, stop them as soon as the
work is done.

### Options of `ipvrent_browser_proxy`

| Option | Meaning |
|---|---|
| `package_id`, `country`, `mode` | Package, exit country, `sticky` (default) or `rotating` |
| `proxy_url` | Use this `http://user:pass@host:port` instead of a package |
| `launch_chrome` | `false`: only the local proxy, for any app that takes a proxy server without credentials |
| `headless` | Chrome without a window |
| `profile_dir` | Keep this profile between runs instead of a temporary one. A new or empty directory, or one the tool created before; an everyday Chrome profile is refused |
| `start_url` | Page to open first |
| `extension_dir` | Unpacked extension to load (Chromium, Chrome for Testing) |

The browser is found automatically; set `IPVRENT_CHROME_PATH` to use another one.

The same window also serves Playwright (`chromium.connectOverCDP(browser.cdp_http)`) and
Playwright MCP (`--cdp-endpoint <browser.cdp_http>`).
