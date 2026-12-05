import { ProxyAgent } from "undici";
import { ApiError, type IpvrentClient } from "./client.js";

export type Protocol = "http" | "socks5";

export interface GeneratedProxy {
  host: string;
  port: number;
  username: string;
  password: string;
  rotation_url?: string | null;
}

export interface GeneratedList {
  count: number;
  proxies: GeneratedProxy[];
}

export interface GenerateOptions {
  count?: number;
  mode?: "sticky" | "rotating";
  protocol?: Protocol;
  ttlMinutes?: number;
  geo?: { country?: string; state?: string; city?: string; asn?: string };
}

// Ask the engine to assemble `count` connections for a package (POST /packages/{id}/proxies). The
// engine owns the supplier vocabulary; we only pass our contract's shape and read back the strings.
export function generateConnections(
  client: IpvrentClient,
  packageId: number,
  opts: GenerateOptions,
): Promise<GeneratedList> {
  const body: Record<string, unknown> = {};
  if (opts.count !== undefined) body.count = opts.count;
  if (opts.mode) body.mode = opts.mode;
  if (opts.protocol) body.protocol = opts.protocol;
  if (opts.ttlMinutes !== undefined) body.ttl_minutes = opts.ttlMinutes;
  if (opts.geo && Object.keys(opts.geo).length) body.geo = opts.geo;
  return client.post<GeneratedList>(`/packages/${packageId}/proxies`, body);
}

interface PackageCard {
  status?: string;
  credentials?: { username: string; password: string } | null;
  credentials_retired?: boolean;
  addresses?: { host: string; port_http: number | null; port_socks: number | null }[];
  endpoint?: { country?: string; rotation_url?: string | null } | null;
}

// Connections for any package. A traffic package assembles them on request; a package of fixed
// addresses (ISP, datacenter IPv4, mobile) has nothing to assemble - its connections are its own
// addresses under the package's one login, read off the package card. The engine tells the two
// apart (`unsupported_capability` on assembly), so no list of products is kept here to go stale.
export async function connectionsFor(client: IpvrentClient, packageId: number, opts: GenerateOptions): Promise<GeneratedList> {
  let refusal: ApiError;
  try {
    return await generateConnections(client, packageId, opts);
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "unsupported_capability") throw e;
    refusal = e;
  }
  const card = await client.get<PackageCard>(`/packages/${packageId}`);
  if (!card.addresses) throw refusal;
  return fixedAddresses(card, card.addresses, opts);
}

// Everything a fixed address cannot do is refused out loud: handing back an address in another
// country, or ignoring a city, would let the agent report a result from a place it never was.
// `mode` and `ttl_minutes` are not refused - every fixed address is "sticky" already.
function fixedAddresses(card: PackageCard, addresses: NonNullable<PackageCard["addresses"]>, opts: GenerateOptions): GeneratedList {
  const { country: wanted, ...narrower } = opts.geo ?? {};
  if (Object.values(narrower).some((v) => v !== undefined)) {
    throw new ApiError(0, "targeting_unavailable", "This package's addresses are fixed: a state, city or ASN cannot be chosen. Use a residential package for that.");
  }
  const country = card.endpoint?.country?.toLowerCase();
  if (wanted && country && wanted.toLowerCase() !== country) {
    throw new ApiError(0, "wrong_country", `This package's addresses are in ${country.toUpperCase()}, not ${wanted.toUpperCase()}. Use a residential package, or buy addresses in that country.`);
  }
  if (card.status === "closed") {
    throw new ApiError(0, "package_closed", "This package's term is over and its addresses are no longer held. Buy a new package.");
  }
  if (card.credentials_retired || card.status === "expired") {
    throw new ApiError(0, "package_expired", "This package's term is over and its password no longer works. Prolong the package to keep these addresses.");
  }
  if (card.status === "suspended") {
    throw new ApiError(0, "package_suspended", "This package is suspended. Contact ipv.rent support.");
  }
  const creds = card.credentials;
  if (!creds || card.status === "provisioning") {
    throw new ApiError(0, "package_not_ready", "The package is still being set up; its addresses appear once it is ready. Try again in a minute.");
  }
  const protocol = opts.protocol ?? "http";
  const rotationUrl = card.endpoint?.rotation_url ?? null;
  const all = addresses.flatMap((a) => {
    const port = protocol === "socks5" ? a.port_socks : a.port_http;
    return port ? [{ host: a.host, port, username: creds.username, password: creds.password, rotation_url: rotationUrl }] : [];
  });
  if (all.length === 0) throw new ApiError(0, "protocol_unavailable", `This package's addresses do not accept ${protocol}.`);
  const proxies = opts.count ? all.slice(0, opts.count) : all;
  return { count: proxies.length, proxies };
}

// A connection URL in the form every HTTP client expects. Credentials are URL-encoded.
export function proxyUrl(p: GeneratedProxy, protocol: Protocol = "http"): string {
  const scheme = protocol === "socks5" ? "socks5" : "http";
  return `${scheme}://${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@${p.host}:${p.port}`;
}

// Fetch a URL THROUGH an http proxy (undici ProxyAgent). ProxyAgent does not speak socks5, so the
// fetch-based tools use http mode; a socks5 connection string is still handed to the user for their
// own socks-capable client.
export async function fetchThroughProxy(
  url: string,
  httpProxyUrl: string,
  timeoutMs = 25_000,
): Promise<{ status: number; ok: boolean; length: number; body: string }> {
  const dispatcher = new ProxyAgent(httpProxyUrl);
  try {
    const res = await fetch(url, {
      dispatcher,
      signal: AbortSignal.timeout(timeoutMs),
    } as RequestInit & { dispatcher: ProxyAgent });
    const body = await res.text();
    return { status: res.status, ok: res.ok, length: body.length, body };
  } catch (e) {
    throw new ApiError(0, "fetch_failed", fetchFailure(e, timeoutMs));
  }
}

// Told apart only as far as the person can act on it: too slow, or not reachable (with the system's
// error code - this runs on their own computer, so it describes nothing of ours).
function fetchFailure(e: unknown, timeoutMs: number): string {
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
    return `The page did not answer through the proxy within ${Math.round(timeoutMs / 1000)} seconds.`;
  }
  for (let c: unknown = e; c instanceof Error; c = c.cause) {
    const code = (c as NodeJS.ErrnoException).code;
    if (typeof code === "string") return `The page could not be fetched through the proxy (${code}).`;
  }
  return "The page could not be fetched through the proxy.";
}

// Ready-to-paste snippets for the tools people already use, so "I have a proxy" becomes "my code
// uses it" in one step.
export function snippets(p: GeneratedProxy, protocol: Protocol = "http"): Record<string, string> {
  const url = proxyUrl(p, protocol);
  return {
    curl: `curl -x ${url} https://api.ipify.org`,
    python_requests: [
      "import requests",
      `proxies = {"http": "${url}", "https": "${url}"}`,
      'print(requests.get("https://api.ipify.org", proxies=proxies).text)',
    ].join("\n"),
    node_undici: [
      'import { ProxyAgent } from "undici";',
      `const res = await fetch("https://api.ipify.org", { dispatcher: new ProxyAgent("${url}") });`,
      "console.log(await res.text());",
    ].join("\n"),
    playwright: `const browser = await chromium.launch({ proxy: { server: "${protocol}://${p.host}:${p.port}", username: ${JSON.stringify(
      p.username,
    )}, password: ${JSON.stringify(p.password)} } });`,
    scrapy: `# Request(url, meta={"proxy": "${url}"})`,
  };
}
