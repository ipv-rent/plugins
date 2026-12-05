import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApiError, IpvrentClient } from "./client.js";
import { launchChrome, type LaunchedBrowser } from "./chrome.js";
import { parseProxyUrl, startForwarder, type Forwarder, type UpstreamProxy } from "./forwarder.js";
import { connectionsFor, fetchThroughProxy, proxyUrl, snippets, type Protocol } from "./proxy.js";
import { VERSION } from "./version.js";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

// "local" is the stdio server on the user's machine; "hosted" is the shared HTTP server. The hosted one
// must never make OUR server fetch an arbitrary URL or show OUR server's IP, so the tools that would do
// either are local only.
export type Mode = "local" | "hosted";

export interface ToolContext {
  mode: Mode;
  client: IpvrentClient;
  /** Origins whose `/r/<token>` links ipvrent_rotate may call. */
  rotationOrigins: string[];
  /** Local only: the free "my IP" source. */
  geoLookupUrl?: string;
  /** Local only: forwarders and browsers started in this process. */
  local?: LocalRuntime;
}

interface LocalSession {
  forwarder: Forwarder;
  browser?: LaunchedBrowser;
}

// Forwarders live inside the stdio server, so they last as long as the agent session that started them.
export class LocalRuntime {
  readonly sessions = new Map<number, LocalSession>();

  async stop(port?: number): Promise<number[]> {
    const ports = port === undefined ? [...this.sessions.keys()] : this.sessions.has(port) ? [port] : [];
    for (const p of ports) {
      const s = this.sessions.get(p)!;
      await s.browser?.stop();
      await s.forwarder.close();
      this.sessions.delete(p);
    }
    return ports;
  }
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const PACKAGE_ID = "Package id, from ipvrent_account";
const COUNTRY = "ISO 3166-1 alpha-2, e.g. us, de, br";
const STICKY_DEFAULT = "sticky (default) keeps one exit IP; rotating picks a new one on every connection";

// What a purchase of fixed addresses (ISP, datacenter IPv4, mobile) takes besides the product. The
// values come from ipvrent_catalog's options for the product; the API refuses a field of the other
// family by name, so traffic purchases simply leave these out.
const FIXED_FIELDS = {
  country: z.string().optional().describe("Fixed addresses: ISO 3166-1 alpha-2, e.g. us, de"),
  operator: z.string().optional().describe("Fixed addresses: a location id from the plan's operators (required for isp and ipv4)"),
  period: z.string().optional().describe("Fixed addresses: week, 2_weeks, month, 2_months or 3_months as the country lists them; isp is sold in whole months"),
  quantity: z.number().int().positive().optional().describe("Fixed addresses: how many, 1 by default, up to the country's quantity_max"),
  plan: z.string().optional().describe("Fixed addresses: a plan id, when the country has more than one"),
};

// Every authenticated tool maps to a published /api/v1 operation (see openapi-public.yaml).
export function registerTools(server: McpServer, ctx: ToolContext): void {
  const { client, mode } = ctx;
  const local = mode === "local";
  // A local server without a key still offers the helpers that need no account: they take a proxy URL
  // the user already has (for example from the hosted connector's ipvrent_connection).
  const withKey = !local || client.hasKey;

  if (local) {
    server.registerTool(
      "ipvrent_ipinfo",
      {
        title: "My IP and geo",
        description:
          "Show this computer's current public IP, its location (country, region, city, time zone) and network (ASN, organization). Works with no ipv.rent account.",
        inputSchema: {},
        annotations: READ,
      },
      () =>
        safe(async () => {
          const unavailable = (status: number) =>
            new ApiError(status, "ip_lookup_unavailable", "The IP lookup is unavailable right now. Try again in a minute.");
          let res: Response;
          try {
            res = await fetch(ctx.geoLookupUrl!, {
              headers: { Accept: "application/json", "User-Agent": `ipvrent-mcp/${VERSION} (local)` },
              signal: AbortSignal.timeout(10_000),
            });
          } catch {
            throw unavailable(0);
          }
          // A block or challenge page from the CDN is HTML: report the lookup as unavailable instead of
          // handing a parse error to the model.
          if (!res.ok || !(res.headers.get("content-type") ?? "").includes("application/json")) throw unavailable(res.status);
          return res.json();
        }),
    );
  }

  if (withKey) {
    // --- Catalog and price (catalog:read) ---
    server.registerTool(
      "ipvrent_catalog",
      {
        title: "Proxy catalog",
        description:
          "List proxy products (residential, ISP, datacenter IPv4, mobile) or, with a product slug, its options and prices. Needs the catalog:read permission.",
        inputSchema: { product: z.string().optional().describe("Product slug, e.g. residential, isp or ipv4") },
        annotations: READ,
      },
      (a) =>
        safe(() =>
          client.get(a.product ? `/products/${encodeURIComponent(a.product)}/options` : "/products"),
        ),
    );

    server.registerTool(
      "ipvrent_quote",
      {
        title: "Quote a purchase",
        description:
          "Price a purchase without buying. Residential takes product + volume (GB); ISP, datacenter IPv4 and mobile take country, operator, period and quantity from ipvrent_catalog's options. Always quote before ipvrent_provision. Needs catalog:read.",
        inputSchema: {
          product: z.string().describe("Product slug, e.g. residential, isp or ipv4"),
          volume: z.number().int().positive().optional().describe("GB for metered products"),
          ...FIXED_FIELDS,
        },
        annotations: READ,
      },
      (a) =>
        safe(() =>
          client.post(
            "/quote",
            clean({ product: a.product, volume: a.volume, country: a.country, period: a.period, operator: a.operator, quantity: a.quantity, plan: a.plan }),
          ),
        ),
    );

    // --- Account (packages:read + billing:read) ---
    server.registerTool(
      "ipvrent_account",
      {
        title: "Account overview",
        description:
          "Show the account balance and the proxy packages this API key can see. Needs billing:read and packages:read.",
        inputSchema: {},
        annotations: READ,
      },
      () =>
        safe(async () => {
          const [balance, packages] = await Promise.allSettled([client.get("/balance"), client.get("/packages")]);
          if (balance.status === "rejected" && packages.status === "rejected") throw balance.reason;
          return {
            balance: settled(balance),
            packages: settled(packages),
          };
        }),
    );

    // --- Provision (packages:write, idempotent, SPENDS MONEY) ---
    server.registerTool(
      "ipvrent_provision",
      {
        title: "Buy a proxy package (charges the balance)",
        description:
          "Buy a proxy package. THIS SPENDS MONEY: the price is charged to the ipv.rent account balance. " +
          "Before calling: quote with ipvrent_quote and get the user's explicit confirmation of product, volume or period, and price. " +
          "Residential: product=residential + volume (GB). ISP, datacenter IPv4, mobile: product + country + operator + period (+ quantity); all addresses of one purchase are one package. " +
          "Pass a fresh idempotency_key per purchase and reuse it only to retry the same purchase after an error or timeout - the purchase then happens at most once. " +
          "Needs the packages:write permission; a key without it cannot buy.",
        inputSchema: {
          product: z.string().describe("Product slug, e.g. residential, isp or ipv4"),
          volume: z.number().int().positive().optional().describe("GB for metered products"),
          ...FIXED_FIELDS,
          auto_renew: z.boolean().optional().describe("Fixed addresses: renew before the term ends. Default: on for ipv4, off for isp"),
          client_reference: z
            .string()
            .max(64)
            .optional()
            .describe("Your own label for this order, up to 64 characters, e.g. a deal or ticket id. Not unique; ipv.rent only stores it"),
          idempotency_key: z
            .string()
            .min(8)
            .max(128)
            .regex(/^[A-Za-z0-9._:-]+$/)
            .describe("A unique value for this purchase, e.g. a UUID. Reuse it only when retrying the same purchase."),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      (a) =>
        safe(() =>
          client.post(
            "/packages",
            clean({
              product: a.product,
              volume: a.volume,
              country: a.country,
              period: a.period,
              operator: a.operator,
              quantity: a.quantity,
              plan: a.plan,
              auto_renew: a.auto_renew,
              client_reference: a.client_reference,
            }),
            { "Idempotency-Key": a.idempotency_key },
          ),
        ),
    );

    // --- Connection strings for a package (packages:read: they format the credentials the package card already shows) ---
    server.registerTool(
      "ipvrent_connection",
      {
        title: "Get connection strings",
        description:
          "Ready connection strings for an existing package, with snippets for curl / python / node / Playwright. Residential: N strings in any country/geo, traffic billed by use. ISP, datacenter IPv4 and mobile: the package's own addresses (they stay in its country; mode does not apply). Does not buy anything. Needs packages:read.",
        inputSchema: {
          package_id: z.number().int().positive().describe(PACKAGE_ID),
          count: z
            .number()
            .int()
            .min(1)
            .max(500)
            .optional()
            .describe("How many strings, 1 to 500 (default 1). Sticky: each string is its own exit IP; rotating: the strings are the same"),
          mode: z
            .enum(["sticky", "rotating"])
            .optional()
            .describe("Residential: rotating (default) picks a new exit IP on every connection, sticky keeps one for ttl_minutes"),
          protocol: z.enum(["http", "socks5"]).optional().describe("http (default) or socks5"),
          ttl_minutes: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Residential, sticky: how long the exit IP is held, within the package's limits. Default: the package's"),
          country: z.string().length(2).optional().describe(COUNTRY),
          state: z.string().optional().describe("Residential, with country: a state code, e.g. california. Best effort"),
          city: z.string().optional().describe("Residential, with country: a city code. Best effort"),
          asn: z.string().optional().describe("Residential, with country: a network operator (ASN) code. Best effort"),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (a) =>
        safe(async () => {
          const protocol = (a.protocol ?? "http") as Protocol;
          const list = await connectionsFor(client, a.package_id, {
            count: a.count,
            mode: a.mode,
            protocol,
            ttlMinutes: a.ttl_minutes,
            geo: clean({ country: a.country, state: a.state, city: a.city, asn: a.asn }),
          });
          const first = list.proxies[0];
          return {
            count: list.count,
            proxies: list.proxies.map((p) => ({
              url: proxyUrl(p, protocol),
              host: p.host,
              port: p.port,
              username: p.username,
              password: p.password,
              rotation_url: p.rotation_url ?? null,
            })),
            snippets: first ? snippets(first, protocol) : undefined,
          };
        }),
    );

    // --- Browser wiring as configuration (works in both modes: nothing is started) ---
    server.registerTool(
      "ipvrent_playwright_proxy",
      {
        title: "Proxy config for Playwright",
        description:
          "Get a proxy wired for Playwright and Playwright MCP: the launch `proxy` option and a Playwright MCP config file. " +
          (local
            ? "For Playwriter, or any tool that cannot take proxy credentials, use ipvrent_browser_proxy instead."
            : "For Playwriter, use ipvrent_browser_proxy from the local ipv.rent helper on the user's machine."),
        inputSchema: {
          package_id: z.number().int().positive().describe(PACKAGE_ID),
          country: z.string().length(2).optional().describe(COUNTRY),
          mode: z.enum(["sticky", "rotating"]).optional().describe(STICKY_DEFAULT),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (a) =>
        safe(async () => {
          const p = await oneConnection(client, a.package_id, a.mode ?? "sticky", a.country);
          const proxy = { server: `http://${p.host}:${p.port}`, username: p.username, password: p.password };
          // No `--proxy-server user:pass@...` flag: a command line is readable by every user of the
          // machine (ps) and stays in the MCP client's config. The password goes in a file instead.
          return {
            playwright_launch_option: { proxy },
            playwright_mcp_config_file: { browser: { launchOptions: { proxy } } },
            playwright_mcp:
              "Save playwright_mcp_config_file as a JSON file that only this user can read (chmod 600) and start Playwright MCP with --config <file>. " +
              (local
                ? "Or start ipvrent_browser_proxy and give Playwright MCP --cdp-endpoint <browser.cdp_http>: no password on any command line."
                : "Do not put the password in --proxy-server: other users of the computer can read command lines."),
            connection: { url: proxyUrl(p, "http"), host: p.host, port: p.port, username: p.username, password: p.password },
          };
        }),
    );
  }

  // --- Rotate the exit IP via a connection's rotation link (no key: the link is the credential) ---
  server.registerTool(
    "ipvrent_rotate",
    {
      title: "Rotate IP",
      description:
        "Rotate the exit IP by calling a connection's rotation_url (the /r/<token> link returned by ipvrent_connection).",
      inputSchema: { rotation_url: z.string().url().describe("The rotation_url from a connection") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a) =>
      safe(async () => {
        const url = checkRotationUrl(a.rotation_url, ctx.rotationOrigins);
        let res: Response;
        try {
          res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
        } catch {
          throw new ApiError(0, "network", "Could not reach the rotation link. Try again in a moment.");
        }
        return { status: res.status, body: safeParse((await res.text()).slice(0, 4_000)) };
      }),
  );

  if (!local) return;

  // ---------------- Local only: these act on the user's own machine ----------------

  server.registerTool(
    "ipvrent_fetch_via_proxy",
    {
      title: "Fetch a URL through a proxy",
      description:
        "Fetch a URL from this computer through a proxy and see the page as a local user in the chosen country sees it: geo-testing, localized prices and content, ad checks. " +
        "Give either package_id (+ country) to assemble a fresh connection, or proxy_url (an http:// url from ipvrent_connection).",
      inputSchema: {
        url: z.string().url().describe("The page to fetch"),
        package_id: z.number().int().positive().optional().describe(PACKAGE_ID),
        country: z.string().length(2).optional().describe(COUNTRY),
        proxy_url: z.string().optional().describe("http://user:pass@host:port from ipvrent_connection"),
        max_bytes: z.number().int().positive().max(200_000).optional().describe("Return at most this many characters of the page (default 20000)"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a) =>
      safe(async () => {
        const upstream = await resolveUpstream(ctx, a.proxy_url, a.package_id, a.country, "rotating");
        const r = await fetchThroughProxy(a.url, proxyUrlOf(upstream));
        return {
          via_country: a.proxy_url ? "as configured in proxy_url" : (a.country ?? "default"),
          status: r.status,
          bytes: r.length,
          body: r.body.slice(0, a.max_bytes ?? 20_000),
        };
      }),
  );

  if (client.hasKey) {
    server.registerTool(
      "ipvrent_geo_compare",
      {
        title: "Compare a URL across countries",
        description:
          "Fetch one URL from this computer through residential IPs in several countries and report status, size and a snippet for each - geo-testing, ad verification, localized pages.",
        inputSchema: {
          package_id: z.number().int().positive().describe("Residential package id, from ipvrent_account"),
          url: z.string().url().describe("The page to fetch"),
          countries: z.array(z.string().length(2)).min(1).max(8).describe("1 to 8 ISO 3166-1 alpha-2 codes, e.g. [\"us\", \"de\"]"),
          snippet_bytes: z.number().int().positive().max(5_000).optional().describe("Characters of each page to return (default 500)"),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      (a) =>
        safe(async () => {
          const limit = a.snippet_bytes ?? 500;
          const results = await Promise.all(
            a.countries.map(async (country) => {
              try {
                const p = await oneConnection(client, a.package_id, "rotating", country);
                const r = await fetchThroughProxy(a.url, proxyUrl(p, "http"));
                return { country, status: r.status, bytes: r.length, snippet: r.body.slice(0, limit) };
              } catch (e) {
                if (!(e instanceof ApiError)) console.error("ipvrent geo_compare failed:", e);
                return { country, error: e instanceof ApiError ? e.message : UNEXPECTED };
              }
            }),
          );
          return { url: a.url, results };
        }),
    );
  }

  server.registerTool(
    "ipvrent_browser_proxy",
    {
      title: "Browser through a proxy (Playwriter, Playwright)",
      description:
        "Start a credential-free local proxy on 127.0.0.1 that forwards through an ipv.rent proxy, and (by default) open a separate Chrome window that uses it. " +
        "Playwriter, Playwright and Playwright MCP attach to that window over CDP; any app that takes a proxy server without credentials can use the local proxy. " +
        "Give either package_id (+ country) or proxy_url. The person's everyday Chrome profile is never touched: profile_dir must be a new or empty directory, or one this tool created before. Runs until ipvrent_browser_proxy_stop or the end of this session.",
      inputSchema: {
        package_id: z.number().int().positive().optional().describe(PACKAGE_ID),
        country: z.string().length(2).optional().describe(COUNTRY),
        mode: z.enum(["sticky", "rotating"]).optional().describe(STICKY_DEFAULT),
        proxy_url: z.string().optional().describe("http://user:pass@host:port from ipvrent_connection"),
        launch_chrome: z.boolean().optional().describe("Open a separate Chrome window through the proxy (default true)"),
        headless: z.boolean().optional().describe("Run Chrome without a window (default false)"),
        profile_dir: z
          .string()
          .optional()
          .describe(
            "Keep this Chrome profile between runs (logins, an installed Playwriter extension): a new or empty directory, or one this tool created before. Default: a fresh temporary profile",
          ),
        start_url: z.string().url().optional().describe("Page to open first (default about:blank)"),
        extension_dir: z
          .string()
          .optional()
          .describe("Unpacked extension to load, e.g. Playwriter's. Works with Chromium and Chrome for Testing; Google Chrome ignores it"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a) =>
      safe(async () => {
        const upstream = await resolveUpstream(ctx, a.proxy_url, a.package_id, a.country, a.mode ?? "sticky");
        const forwarder = await startForwarder(upstream);
        const session: LocalSession = { forwarder };
        ctx.local!.sessions.set(forwarder.port, session);
        if (a.launch_chrome !== false) {
          try {
            session.browser = await launchChrome({
              proxyServer: forwarder.url,
              headless: a.headless,
              userDataDir: a.profile_dir,
              url: a.start_url,
              extensionDir: a.extension_dir,
            });
          } catch (e) {
            await ctx.local!.stop(forwarder.port);
            throw e;
          }
        }
        return describeSession(session, a.proxy_url ? null : (a.country ?? null));
      }),
  );

  server.registerTool(
    "ipvrent_browser_proxy_stop",
    {
      title: "Stop a local browser proxy",
      description:
        "Stop a local proxy started by ipvrent_browser_proxy (and close the Chrome window it opened). Without a port, stop all of them.",
      inputSchema: { port: z.number().int().positive().optional().describe("The local proxy's port from ipvrent_browser_proxy. Omit to stop all") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (a) =>
      safe(async () => {
        const stopped = await ctx.local!.stop(a.port);
        return { stopped_ports: stopped };
      }),
  );
}

// ---- helpers ----

function describeSession(s: LocalSession, country: string | null): Record<string, unknown> {
  const f = s.forwarder;
  const out: Record<string, unknown> = {
    local_proxy: f.url,
    exit_country: country ?? "as configured",
    any_app: `Point the app at ${f.url} (HTTP proxy, no credentials). Chrome: --proxy-server=${f.url}`,
    playwright_mcp_flag: `--proxy-server ${f.url}`,
    stop: `ipvrent_browser_proxy_stop with port ${f.port}`,
  };
  if (s.browser) {
    const b = s.browser;
    out.browser = {
      pid: b.pid,
      profile_dir: b.userDataDir,
      temporary_profile: b.temporaryProfile,
      cdp_http: b.cdpHttp,
      cdp_websocket: b.cdpWebSocket,
    };
    out.playwriter = {
      mcp: `Call Playwriter's session_new with direct: "${b.cdpWebSocket}"`,
      cli: `playwriter session new --direct ${b.cdpWebSocket}`,
      extension_alternative:
        "Or use the Playwriter extension in this window: install it from the Chrome Web Store here (pass profile_dir to keep it), or with Chromium / Chrome for Testing pass extension_dir. Every tab of this window goes through the proxy.",
    };
    out.playwright = `const browser = await chromium.connectOverCDP("${b.cdpHttp}"); const page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].newPage();`;
    out.playwright_mcp_cdp = `npx @playwright/mcp@latest --cdp-endpoint ${b.cdpHttp}`;
    out.check = "Open https://api.ipify.org in that window - it shows the proxy's IP, not this computer's.";
  }
  return out;
}

async function resolveUpstream(
  ctx: ToolContext,
  rawProxyUrl: string | undefined,
  packageId: number | undefined,
  country: string | undefined,
  mode: "sticky" | "rotating",
): Promise<UpstreamProxy> {
  if (rawProxyUrl) {
    try {
      return parseProxyUrl(rawProxyUrl);
    } catch (e) {
      throw new ApiError(0, "bad_proxy_url", (e as Error).message);
    }
  }
  if (packageId === undefined) {
    throw new ApiError(0, "no_proxy", "Give package_id (to assemble a connection) or proxy_url.");
  }
  const p = await oneConnection(ctx.client, packageId, mode, country);
  return { host: p.host, port: p.port, username: p.username, password: p.password };
}

async function oneConnection(
  client: IpvrentClient,
  packageId: number,
  mode: "sticky" | "rotating",
  country: string | undefined,
) {
  const list = await connectionsFor(client, packageId, {
    count: 1,
    mode,
    protocol: "http",
    geo: clean({ country }),
  });
  const p = list.proxies[0];
  if (!p) throw new ApiError(0, "no_proxy", "The package returned no connection.");
  return p;
}

function proxyUrlOf(u: UpstreamProxy): string {
  return `http://${encodeURIComponent(u.username)}:${encodeURIComponent(u.password)}@${u.host}:${u.port}`;
}

// Rotation links are bearer links on OUR origin. Anything else would turn this tool into "make a GET
// to any URL" - from the user's machine locally, from our server when hosted.
export function checkRotationUrl(raw: string, origins: string[]): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ApiError(0, "bad_rotation_url", "rotation_url is not a valid URL.");
  }
  // Only the characters a link token is made of: an encoded slash (%2F, ..%2F) never reaches the server.
  if (!origins.includes(u.origin) || !/^\/r\/[A-Za-z0-9_-]{1,200}$/.test(u.pathname) || u.search || u.hash || u.username || u.password) {
    throw new ApiError(
      0,
      "bad_rotation_url",
      "Only rotation links issued by ipv.rent can be used - the rotation_url field from ipvrent_connection.",
    );
  }
  return u;
}

// An ApiError carries a sentence meant for the user. Anything else is a fault whose text (Node, undici,
// a stack) means nothing to them and can describe the server it happened on: it goes to stderr - the
// MCP client's log locally, the container log when hosted - and the user gets a neutral sentence.
export async function safe(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await fn(), null, 2) }] };
  } catch (e) {
    if (e instanceof ApiError) return { content: [{ type: "text", text: e.message }], isError: true };
    console.error("ipvrent tool failed:", e);
    return { content: [{ type: "text", text: UNEXPECTED }], isError: true };
  }
}

const UNEXPECTED = "Something went wrong. Try again in a minute.";

function settled(r: PromiseSettledResult<unknown>): unknown {
  return r.status === "fulfilled" ? r.value : { error: r.reason instanceof ApiError ? r.reason.message : "unavailable" };
}

// Drop undefined entries so an optional field never reaches the API as an explicit null.
function clean(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

function safeParse(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}
