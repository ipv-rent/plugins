import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IpvrentClient } from "../src/client.js";
import { buildServer } from "../src/server.js";
import { LocalRuntime } from "../src/tools.js";
import { FULL_KEY, startMockUpstream } from "./helpers/mock-upstream.js";

async function connect(apiBase: string, apiKey: string | null, geoLookupUrl = "http://127.0.0.1:9/unused") {
  const runtime = new LocalRuntime();
  const server = buildServer({
    mode: "local",
    client: new IpvrentClient({ apiBase, apiKey, channel: "local", missingKeyHint: "no key", rejectedKeyHint: "bad key" }),
    rotationOrigins: ["https://ipv.rent"],
    geoLookupUrl,
    local: runtime,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  return { client, runtime, close: async () => { await client.close(); await server.close(); await runtime.stop(); } };
}

describe("local (stdio) tool set", () => {
  it("offers only keyless helpers without a key", async () => {
    const c = await connect("http://127.0.0.1:9/api/v1", null);
    try {
      const names = (await c.client.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(names, ["ipvrent_browser_proxy", "ipvrent_browser_proxy_stop", "ipvrent_fetch_via_proxy", "ipvrent_ipinfo", "ipvrent_rotate"]);
    } finally {
      await c.close();
    }
  });

  it("offers everything with a key, and starts a credential-free local proxy from a package", async () => {
    const up = await startMockUpstream();
    const c = await connect(up.url, FULL_KEY);
    try {
      const names = (await c.client.listTools()).tools.map((t) => t.name);
      for (const n of ["ipvrent_geo_compare", "ipvrent_provision", "ipvrent_browser_proxy", "ipvrent_ipinfo"]) assert.ok(names.includes(n), n);

      const res = (await c.client.callTool({ name: "ipvrent_browser_proxy", arguments: { package_id: 7, country: "de", launch_chrome: false } })) as {
        content: { text: string }[];
        isError?: boolean;
      };
      assert.notEqual(res.isError, true, res.content[0]?.text);
      const out = JSON.parse(res.content[0]!.text) as { local_proxy: string; playwright_mcp_flag: string };
      assert.match(out.local_proxy, /^http:\/\/127\.0\.0\.1:\d+$/);
      // The upstream password never appears in what the agent is told to use.
      assert.ok(!res.content[0]!.text.includes("p@ss"));
      assert.equal(c.runtime.sessions.size, 1);
      const generate = up.requests.find((r) => r.path === "/packages/7/proxies")!;
      assert.deepEqual((generate.body as { geo: unknown }).geo, { country: "de" });

      const stop = (await c.client.callTool({ name: "ipvrent_browser_proxy_stop", arguments: {} })) as { content: { text: string }[] };
      assert.match(stop.content[0]!.text, /stopped_ports/);
      assert.equal(c.runtime.sessions.size, 0);
    } finally {
      await c.close();
      await up.close();
    }
  });
});

describe("ipvrent_ipinfo", () => {
  it("returns the lookup and reports a non-JSON answer as unavailable", async () => {
    const agents: string[] = [];
    const lookup = http.createServer((req, res) => {
      agents.push(String(req.headers["user-agent"]));
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ip: "203.0.113.7", location: { country_code: "DE" } }));
      } else {
        res.writeHead(403, { "content-type": "text/html" });
        res.end("<html>challenge</html>");
      }
    });
    await new Promise<void>((resolve) => lookup.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(lookup.address() as AddressInfo).port}`;
    type Result = { content: { text: string }[]; isError?: boolean };
    try {
      const ok = await connect("http://127.0.0.1:9/api/v1", null, `${base}/ok`);
      try {
        const res = (await ok.client.callTool({ name: "ipvrent_ipinfo", arguments: {} })) as Result;
        assert.notEqual(res.isError, true);
        assert.match(res.content[0].text, /203\.0\.113\.7/);
      } finally {
        await ok.close();
      }
      const blocked = await connect("http://127.0.0.1:9/api/v1", null, `${base}/blocked`);
      try {
        const res = (await blocked.client.callTool({ name: "ipvrent_ipinfo", arguments: {} })) as Result;
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /unavailable/);
        assert.doesNotMatch(res.content[0].text, /challenge|Unexpected/);
      } finally {
        await blocked.close();
      }
      assert.equal(agents.length, 2);
      assert.ok(agents.every((agent) => agent.startsWith("ipvrent-mcp/")), agents.join(", "));
    } finally {
      lookup.close();
    }
  });
});
