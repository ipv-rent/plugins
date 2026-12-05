import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ApiError, IpvrentClient } from "../src/client.js";
import { connectionsFor } from "../src/proxy.js";
import { buildServer } from "../src/server.js";
import { LocalRuntime } from "../src/tools.js";
import { FULL_KEY, READONLY_KEY, startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

// Connections for every kind of package: residential traffic is assembled by the API, ISP,
// datacenter IPv4 and mobile packages hand out their own addresses.

function apiClient(up: MockUpstream, key = FULL_KEY): IpvrentClient {
  return new IpvrentClient({ apiBase: up.url, apiKey: key, channel: "local", missingKeyHint: "no key", rejectedKeyHint: "bad key" });
}

async function refusal(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof ApiError, String(e));
    return e;
  }
  assert.fail("expected a refusal");
}

describe("connections", () => {
  let up: MockUpstream;
  before(async () => {
    up = await startMockUpstream();
  });
  after(async () => {
    await up.close();
  });

  it("assembles residential connections without reading the package card", async () => {
    const list = await connectionsFor(apiClient(up), 7, { count: 1, geo: { country: "us", city: "dallas" } });
    assert.equal(list.proxies[0]!.host, "gw.example.test");
    assert.ok(!up.requests.some((q) => q.method === "GET" && q.path === "/packages/7"));
  });

  it("hands out an ISP package's own addresses under its login", async () => {
    const list = await connectionsFor(apiClient(up), 9, {});
    assert.equal(list.count, 2);
    assert.deepEqual(
      list.proxies.map((p) => `${p.username}:${p.password}@${p.host}:${p.port}`),
      ["isp-user:s3:cret@203.0.113.10:3128", "isp-user:s3:cret@203.0.113.11:3128"],
    );
    assert.equal(list.proxies[0]!.rotation_url, null);
  });

  it("takes the SOCKS5 port for socks5 and caps the list at count", async () => {
    const list = await connectionsFor(apiClient(up), 9, { count: 1, protocol: "socks5", mode: "rotating", geo: { country: "DE" } });
    assert.equal(list.count, 1);
    assert.equal(list.proxies[0]!.port, 1080);
  });

  it("works with a key that may only read packages", async () => {
    const list = await connectionsFor(apiClient(up, READONLY_KEY), 9, { count: 1 });
    assert.equal(list.proxies[0]!.host, "203.0.113.10");
  });

  it("gives a mobile port its rotation link", async () => {
    const list = await connectionsFor(apiClient(up), 11, {});
    assert.equal(list.proxies[0]!.rotation_url, "https://ipv.rent/r/mob");
  });

  it("refuses a country, a city or a protocol the addresses do not have", async () => {
    const country = await refusal(connectionsFor(apiClient(up), 9, { geo: { country: "us" } }));
    assert.equal(country.code, "wrong_country");
    assert.match(country.message, /in DE, not US/);
    const city = await refusal(connectionsFor(apiClient(up), 9, { geo: { country: "de", city: "berlin" } }));
    assert.equal(city.code, "targeting_unavailable");
    const socks = await refusal(connectionsFor(apiClient(up), 11, { protocol: "socks5" }));
    assert.equal(socks.code, "protocol_unavailable");
  });

  it("says a package past its term needs prolonging instead of handing out a dead password", async () => {
    const e = await refusal(connectionsFor(apiClient(up), 10, {}));
    assert.equal(e.code, "package_expired");
    assert.match(e.message, /Prolong/);
  });

  it("passes any other refusal through", async () => {
    const e = await refusal(connectionsFor(apiClient(up), 404, {}));
    assert.equal(e.status, 404);
  });

  it("buys several ISP addresses in one purchase", async () => {
    const server = buildServer({ mode: "local", client: apiClient(up), rotationOrigins: ["https://ipv.rent"], local: new LocalRuntime() });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(b);
    try {
      const args = { product: "isp", country: "us", operator: "los-angeles", period: "month", quantity: 3, auto_renew: true };
      const res = (await client.callTool({ name: "ipvrent_provision", arguments: { ...args, idempotency_key: "isp-0001-abcdef" } })) as {
        content: { text: string }[];
        isError?: boolean;
      };
      assert.notEqual(res.isError, true, res.content[0]?.text);
      const sent = up.requests.at(-1)!;
      assert.equal(sent.path, "/packages");
      assert.deepEqual(sent.body, args);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("ipvrent_connection returns ready strings for an ISP package", async () => {
    const server = buildServer({ mode: "local", client: apiClient(up), rotationOrigins: ["https://ipv.rent"], local: new LocalRuntime() });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(b);
    try {
      const res = (await client.callTool({ name: "ipvrent_connection", arguments: { package_id: 9, protocol: "socks5" } })) as {
        content: { text: string }[];
        isError?: boolean;
      };
      assert.notEqual(res.isError, true, res.content[0]?.text);
      const out = JSON.parse(res.content[0]!.text) as { count: number; proxies: { url: string }[]; snippets: { curl: string } };
      assert.equal(out.count, 2);
      assert.equal(out.proxies[0]!.url, "socks5://isp-user:s3%3Acret@203.0.113.10:1080");
      assert.match(out.snippets.curl, /203\.0\.113\.10:1080/);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
