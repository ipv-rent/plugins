---
name: proxy
description: Get a working ipv.rent proxy in a chosen country - reuse a package or buy one after confirmation, then return a ready connection string. Use when the user asks for a proxy, an IP in some country, or a connection string.
---

# Get a proxy

Goal: a ready connection string in the country the user wants, from a package they already have
when possible.

1. Call `ipvrent_account`. If the tools are missing or answer "unauthorized", run the `setup`
   skill first.

2. Pick a package from `packages`:
   - residential with traffic left (`traffic.left_gb` > 0) serves any country;
   - an ISP, datacenter IPv4 or mobile package serves only its own country (`endpoint.country`),
     with its own fixed addresses.

3. No suitable package:
   - choose the product with the user:
     - `residential` - changing IPs in any country and city, billed per GB: scraping, geo-testing;
     - `isp` - dedicated addresses of a home internet provider, the same for the whole term:
       accounts, long sessions;
     - `ipv4` - dedicated datacenter addresses, the cheapest;
     - `mobile` - a mobile carrier IP that changes by link;
   - `ipvrent_catalog` for products and prices; with a product it lists the countries, locations
     (`operator`), periods and the most addresses per purchase (`quantity_max`);
   - `ipvrent_quote` for the exact price: residential takes `volume` (GB); ISP, IPv4 and mobile
     take `country`, `operator`, `period` and `quantity` - all addresses of one purchase are one
     package;
   - show the user product, volume or period, and price, and wait for an explicit yes;
   - `ipvrent_provision` with a new `idempotency_key` (for example a UUID). It charges the
     balance. Retry after an error or timeout with the SAME key: the purchase happens at most once.

4. `ipvrent_connection` with `package_id`:
   - residential: `country` (ISO alpha-2: `us`, `de`, `br`) and `count` (default 1);
     `mode: "sticky"` keeps one exit IP, `mode: "rotating"` gives a new IP per connection;
     `state`, `city`, `asn` narrow the location;
   - ISP, datacenter IPv4, mobile: returns the package's own addresses (all, or the first
     `count`); `mode`, `state`, `city`, `asn` do not apply;
   - return `url` (`http://user:pass@host:port`) and `rotation_url` if present.

5. Change the IP of a sticky connection: `ipvrent_rotate` with its `rotation_url`.

6. To use the proxy in code, a browser or Playwriter right away, continue with the `use-proxy` skill.

`insufficient_scope` from `ipvrent_connection` means the key lacks `packages:read`, from
`ipvrent_provision` - `packages:write`; see the `setup` skill.

Lawful use only: geo-testing, QA, ad verification, scraping within a site's terms. No credential
stuffing, account takeover, fraud or evasion of bans for abuse.
