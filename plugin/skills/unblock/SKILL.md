---
name: unblock
description: Diagnose why a web request is blocked and retry it through an ipv.rent residential IP. Use on a 403, a Cloudflare or similar challenge page, a geo block, or a 429 while fetching.
---

# Unblock a request

Diagnose from the symptom:

- **403, "Access denied", challenge page:** a datacenter IP or a non-browser client. A residential
  IP in a plausible country helps; a real browser helps with the rest.
- **451, empty body, "not available in your region":** a geo block. Use a residential IP in a
  country where the content is served.
- **429:** too many requests from one IP. Use `mode: "rotating"` or `ipvrent_rotate`, and slow down.

Then:

1. A residential package with traffic left (`ipvrent_account`). None: the `proxy` skill.
2. Retry through a residential IP in the right country:
   - local helper: `ipvrent_fetch_via_proxy` with `url`, `package_id`, `country`;
   - hosted server only: `ipvrent_connection`, then `curl -x <url> <page>` on the user's machine.
3. Still a challenge: a real browser through the proxy - Playwright with `ipvrent_playwright_proxy`,
   or Playwriter with `ipvrent_browser_proxy` (see `use-proxy`). For a browser profile with its own
   fingerprint, see `antidetect`.

The proxy changes the IP. It does not solve CAPTCHAs or change the browser fingerprint.

Lawful access only: the user's own site, geo-testing, scraping within a site's terms. Do not help
evade a ban imposed for abuse or defeat protections to commit fraud.
