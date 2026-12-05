---
name: geo-check
description: See how a URL looks from one or several countries through ipv.rent residential IPs - geo-testing, ad verification, localized pages or search results. Use when the user asks what a page shows in another country.
---

# Check a URL from other countries

1. Find a residential package with traffic left (`ipvrent_account`). None: the `proxy` skill.
   Each country check uses a little traffic.

2. Fetch the page per country, from the user's machine:
   - **local helper installed:** `ipvrent_geo_compare` with `package_id`, `url` and `countries`
     (ISO alpha-2, up to 8) returns status, size and a snippet per country; for one country,
     `ipvrent_fetch_via_proxy` with `url`, `package_id`, `country`;
   - **hosted server only:** for each country, `ipvrent_connection` with `package_id`, `country`,
     `mode: "rotating"`, then run `curl -sS -L -x <url> -o page-<cc>.html -w '%{http_code} %{size_download} %{url_effective}\n' <page>`
     and compare the files. For pages built by scripts, use Playwright with
     `ipvrent_playwright_proxy` (see `use-proxy`).

3. Report what differs: status codes, redirects, prices and currency, copy, layout, the set of
   search results.

Lawful testing and verification only.
