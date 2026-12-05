---
name: antidetect
description: Put ipv.rent proxies into antidetect browser profiles - AdsPower, Dolphin Anty, GoLogin, Multilogin, Octo Browser, Incogniton and similar. Use when the user sets up browser profiles and needs a proxy per profile.
---

# Proxies in antidetect browser profiles

The rule: **one profile - one stable IP**. A profile whose IP changes between sessions, or jumps
country, looks like a different person each time.

## 1. Pick the product

- **ISP or datacenter IPv4:** a fixed address for the whole period. Best for long-lived profiles.
  One address per profile.
- **Mobile:** a fixed port with a carrier IP; change the IP with the package's rotation link.
- **Residential:** a sticky session per profile - the same IP for `ttl_minutes`, then a new one in
  the same country. Fits short tasks; for weeks-long profiles prefer ISP.

Check what the user already has with `ipvrent_account`; to buy, use the `proxy` skill.

## 2. Get one connection per profile

`ipvrent_connection` with `package_id`, `count` = number of profiles, `country`, and:

- residential: `mode: "sticky"` and `ttl_minutes` (the longest the user accepts);
- `protocol: "socks5"` if the browser or the target works better with SOCKS5; `http` otherwise.

Each item has `host`, `port`, `username`, `password`, and for mobile a `rotation_url`.

## 3. Fill the profile's proxy fields

Every antidetect browser has the same fields in the profile's proxy section:

| Field | Value |
|---|---|
| Type / protocol | HTTP or SOCKS5 - the `protocol` used above |
| Host | `host` |
| Port | `port` |
| Login | `username` |
| Password | `password` |
| Change IP URL / refresh URL (mobile, where the browser has it) | `rotation_url` |

Most of them also accept one line `host:port:username:password` for bulk import - build one line per
connection. Then press the browser's "Check proxy" button: it should show the expected country.

## 4. Match the profile to the IP

- Timezone, language and geolocation: set them "based on IP" (the default in most of these browsers).
- Do not run the same connection in two profiles at once.
- Residential sticky sessions end after `ttl_minutes`; the next session gets a new IP in the same
  country. Keep the country and, if needed, the city fixed so the profile stays plausible.

Give the user the table above filled in for each profile. Proxy passwords go into the browser's
fields, not into chat logs or shared files.

Follow the rules of the sites the profiles work with. No fraud, account takeover, or evasion of
bans imposed for abuse.
