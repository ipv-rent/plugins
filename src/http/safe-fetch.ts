import dns from "node:dns";
import net from "node:net";
import { Agent, fetch, type Response } from "undici";

// The one place the hosted server fetches a URL that someone else chose: a client's metadata document
// (its client_id is an https URL). Without these checks a client_id of http://169.254.169.254/... or a
// name that resolves to 10.x would make our server read its own network for a stranger.
//
// The address is checked where the socket is opened (the `lookup` hook), not before, so a name that
// answers "public" to a first query and "private" to the second (DNS rebinding) is still refused.

// Two lists: a single BlockList matches IPv4 addresses against IPv4-mapped IPv6 rules and back, which
// would make "::ffff:0:0/96" swallow every IPv4 address.
const blocked4 = new net.BlockList();
const blocked6 = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked4.addSubnet(addr, prefix, "ipv4");
}
for (const [addr, prefix] of [
  // The unspecified address, loopback and the deprecated IPv4-compatible form (::a.b.c.d, also
  // written ::7f00:1). None of them reaches a public host.
  ["::", 96],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  blocked6.addSubnet(addr, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked4.check(address, "ipv4");
  if (family === 6) {
    // The IPv4-mapped form is judged by the IPv4 address it carries; every other form of ::ffff:0:0/96
    // is refused by the list.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return !blocked4.check(mapped[1]!, "ipv4");
    return !blocked6.check(address, "ipv6");
  }
  return false;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

function guardedLookup(hostname: string, options: dns.LookupOptions, callback: LookupCallback): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, []);
    const list = addresses as dns.LookupAddress[];
    // Every answer must be public: picking the first public one would still let a resolver that
    // returns [public, private] steer a retry to the private address.
    if (list.length === 0 || list.some((a) => !isPublicAddress(a.address))) {
      const e = new Error("refused: non-public address") as NodeJS.ErrnoException;
      e.code = "EREFUSED_PRIVATE";
      return callback(e, []);
    }
    if (options.all) return callback(null, list);
    callback(null, list[0]!.address, list[0]!.family);
  });
}

const agent = new Agent({
  connect: { lookup: guardedLookup as never, timeout: 5_000 },
  headersTimeout: 5_000,
  bodyTimeout: 5_000,
  maxRedirections: 0,
});

export class SafeFetchError extends Error {}

// fetch wraps the socket's error: the lookup hook's refusal sits somewhere down the cause chain.
function refusedPrivate(e: unknown): boolean {
  for (let c: unknown = e; c instanceof Error; c = c.cause) {
    if ((c as NodeJS.ErrnoException).code === "EREFUSED_PRIVATE") return true;
  }
  return false;
}

export interface SafeFetchOptions {
  maxBytes: number;
  timeoutMs: number;
}

/** GET an https URL on port 443 of a public host, no redirects, bounded in size and time. */
export async function safeGetJson(rawUrl: string, opts: SafeFetchOptions): Promise<{ json: unknown; maxAge: number | null }> {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:") throw new SafeFetchError("only https is allowed");
  if (url.port && url.port !== "443") throw new SafeFetchError("only port 443 is allowed");
  if (url.username || url.password) throw new SafeFetchError("credentials in the URL are not allowed");
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  // An IP literal never reaches the lookup hook, so it is judged here.
  if (net.isIP(bare) && !isPublicAddress(bare)) throw new SafeFetchError("non-public address");

  let res: Response;
  try {
    res = await fetch(url, {
      dispatcher: agent,
      redirect: "manual",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (e) {
    throw new SafeFetchError(refusedPrivate(e) ? "non-public address" : "fetch failed");
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    throw new SafeFetchError(`status ${res.status}`);
  }
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > opts.maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new SafeFetchError("too large");
  }
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > opts.maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SafeFetchError("too large");
      }
      chunks.push(value);
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new SafeFetchError("not JSON");
  }
  const cc = res.headers.get("cache-control") ?? "";
  const m = /max-age=(\d+)/i.exec(cc);
  return { json, maxAge: /no-store|no-cache/i.test(cc) ? 0 : m ? Number(m[1]) : null };
}
