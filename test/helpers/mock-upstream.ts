import http from "node:http";
import type { AddressInfo } from "node:net";

export const FULL_KEY = "ipvr_" + "F".repeat(40);
export const READONLY_KEY = "ipvr_" + "R".repeat(40);
export const UNKNOWN_KEY = "ipvr_" + "X".repeat(40);

export interface MockUpstream {
  url: string; // .../api/v1
  origin: string;
  requests: { method: string; path: string; key: string | null; idempotencyKey: string | null; body: unknown }[];
  revoked: Set<string>;
  /** When set, every request gets what an edge firewall answers instead of the API: an HTML 403 block
   *  page, a challenge (HTML 403 with cf-mitigated), or an HTML 401/429. */
  edge: null | "block" | "challenge" | "html401" | "html429";
  close(): Promise<void>;
}

// Packages of fixed addresses, as GET /packages/{id} describes them: 9 - ISP in Germany, 10 - the
// same after its term, 11 - a mobile port that rotates by link. Package 7 is residential traffic.
export const FIXED_CARDS: Record<string, Record<string, unknown>> = {
  "9": {
    id: 9, product: "isp", family: "dedicated", status: "active", traffic: null,
    endpoint: { country: "de", operator: null, rotation_url: null, addresses_count: 2 },
    credentials: { username: "isp-user", password: "s3:cret" }, credentials_retired: false,
    addresses: [
      { host: "203.0.113.10", port_http: 3128, port_socks: 1080 },
      { host: "203.0.113.11", port_http: 3128, port_socks: 1080 },
    ],
  },
  "10": {
    id: 10, product: "isp", family: "dedicated", status: "expired", traffic: null,
    endpoint: { country: "de", operator: null, rotation_url: null, addresses_count: 1 },
    credentials: { username: "old-user", password: "old" }, credentials_retired: true,
    addresses: [{ host: "203.0.113.20", port_http: 3128, port_socks: 1080 }],
  },
  "11": {
    id: 11, product: "mobile", family: "dedicated", status: "active", traffic: null,
    endpoint: { country: "us", operator: "Los Angeles", rotation_url: "https://ipv.rent/r/mob", addresses_count: 1 },
    credentials: { username: "mob-user", password: "m0b" }, credentials_retired: false,
    addresses: [{ host: "198.51.100.5", port_http: 8080, port_socks: null }],
  },
};

// A stand-in for the published /api/v1 contract: enough of it to exercise every hosted tool, with a
// key that may do everything and a key without packages:write. No money moves anywhere.
export async function startMockUpstream(): Promise<MockUpstream> {
  const requests: MockUpstream["requests"] = [];
  const revoked = new Set<string>();
  const state: MockUpstream = { url: "", origin: "", requests, revoked, edge: null, close: async () => {} };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : null;
    const auth = req.headers.authorization ?? "";
    const key = auth.startsWith("Bearer ") ? auth.slice(7) : null;
    const path = (req.url ?? "").replace(/^\/api\/v1/, "");
    requests.push({ method: req.method ?? "", path, key, idempotencyKey: (req.headers["idempotency-key"] as string) ?? null, body });
    const send = (status: number, obj: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (state.edge) {
      const status = state.edge === "html401" ? 401 : state.edge === "html429" ? 429 : 403;
      const headers: Record<string, string> = { "Content-Type": "text/html; charset=UTF-8" };
      if (state.edge === "challenge") headers["cf-mitigated"] = "challenge";
      res.writeHead(status, headers);
      return res.end("<!DOCTYPE html><html><body>Access denied</body></html>");
    }
    if (req.url?.startsWith("/r/")) return send(200, { rotated: true });
    if (!key || (key !== FULL_KEY && key !== READONLY_KEY) || revoked.has(key)) {
      return send(401, { error: "The API key is missing, malformed or no longer valid", code: "invalid_api_key" });
    }
    // Issuing connections takes packages:read OR packages:write, as on the engine.
    const write = req.method !== "GET" && path !== "/quote" && !/^\/packages\/\d+\/proxies$/.test(path);
    if (write && key === READONLY_KEY) {
      return send(403, { error: "This API key lacks the packages:write scope", code: "insufficient_scope" });
    }
    if (req.method === "GET" && path === "/products") return send(200, { data: [{ slug: "residential" }] });
    if (req.method === "GET" && path === "/balance") return send(200, { balance: "12.50", currency: "USD" });
    if (req.method === "GET" && path === "/packages") {
      return send(200, { data: [{ id: 7, product: "residential", traffic: { left_gb: 3 } }, ...Object.values(FIXED_CARDS)] });
    }
    const card = /^\/packages\/(\d+)$/.exec(path);
    if (req.method === "GET" && card && FIXED_CARDS[card[1]!]) return send(200, FIXED_CARDS[card[1]!]);
    if (req.method === "POST" && path === "/quote") return send(200, { total: "4.00" });
    if (req.method === "POST" && path === "/packages") return send(201, { id: 8, status: "active" });
    const m = /^\/packages\/(\d+)\/proxies$/.exec(path);
    if (req.method === "POST" && m && FIXED_CARDS[m[1]!]) {
      return send(422, { error: 'This package does not support "lists"', code: "unsupported_capability" });
    }
    if (req.method === "POST" && m && (m[1] === "7" || m[1] === "8")) {
      return send(200, {
        count: 1,
        proxies: [{ host: "gw.example.test", port: 8000, username: "u-" + m[1], password: "p@ss:word", rotation_url: "https://ipv.rent/r/abc" }],
      });
    }
    send(404, { error: "not found", code: "not_found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  state.url = `http://127.0.0.1:${port}/api/v1`;
  state.origin = `http://127.0.0.1:${port}`;
  state.close = () =>
    new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });
  return state;
}
