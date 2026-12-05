import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IpvrentClient } from "../src/client.js";
import { buildServer } from "../src/server.js";
import { LocalRuntime, type Mode } from "../src/tools.js";
import { VERSION } from "../src/version.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");

interface Icon {
  src: string;
  mimeType?: string;
  sizes?: string[];
}

interface ServerJson {
  name: string;
  title: string;
  description: string;
  version: string;
  websiteUrl: string;
  icons: Icon[];
  repository: { url: string; source: string; id?: string };
  remotes: { type: string; url: string }[];
}

const listing = JSON.parse(fs.readFileSync(path.join(ROOT, "server.json"), "utf8")) as ServerJson;

async function connect(mode: Mode) {
  const runtime = new LocalRuntime();
  const server = buildServer({
    mode,
    client: new IpvrentClient({ apiBase: "http://127.0.0.1:9/api/v1", apiKey: "k", channel: mode, missingKeyHint: "no key", rejectedKeyHint: "bad key" }),
    rotationOrigins: ["https://ipv.rent"],
    local: mode === "local" ? runtime : undefined,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  return { client, close: async () => { await client.close(); await server.close(); await runtime.stop(); } };
}

// The registry entry (server.json) is published by hand with mcp-publisher; these keep it valid
// against the registry schema and in step with the code it describes.
describe("registry listing", () => {
  it("names this release", () => {
    assert.equal(listing.version, VERSION);
  });

  it("fits the registry schema's limits", () => {
    assert.match(listing.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    for (const f of ["title", "description"] as const) {
      assert.ok(listing[f].length >= 1 && listing[f].length <= 100, `${f}: ${listing[f].length} characters`);
    }
    // Directories count a description of 40+ characters as a real one.
    assert.ok(listing.description.length >= 40);
    assert.equal(new URL(listing.websiteUrl).protocol, "https:");
    assert.equal(listing.repository.source, "github");
    assert.equal(new URL(listing.repository.url).protocol, "https:");
    for (const r of listing.remotes) assert.equal(new URL(r.url).protocol, "https:", r.url);
  });

  it("has icons the registry accepts, on our own domain", () => {
    assert.ok(listing.icons.length > 0);
    for (const icon of listing.icons) {
      const u = new URL(icon.src);
      assert.equal(u.protocol, "https:", icon.src);
      assert.ok(u.hostname === "ipv.rent" || u.hostname.endsWith(".ipv.rent"), icon.src);
      assert.ok(icon.src.length <= 255);
      assert.ok(["image/png", "image/jpeg", "image/jpg", "image/svg+xml", "image/webp"].includes(icon.mimeType ?? ""), icon.mimeType);
      for (const s of icon.sizes ?? []) assert.match(s, /^(\d+x\d+|any)$/);
    }
    // A client that cannot draw SVG still gets a bitmap.
    assert.ok(listing.icons.some((i) => i.mimeType === "image/png"));
  });

  it("matches what the server says about itself in initialize", async () => {
    const c = await connect("hosted");
    try {
      const info = c.client.getServerVersion()!;
      assert.equal(info.version, listing.version);
      assert.equal(info.title, listing.title);
      assert.equal(info.websiteUrl, listing.websiteUrl);
      assert.deepEqual(info.icons, listing.icons);
    } finally {
      await c.close();
    }
  });
});

// What a model reads before it picks a tool and fills in arguments: every tool and argument says
// what it is, and every tool says whether it reads or writes.
describe("tool descriptions", () => {
  for (const mode of ["hosted", "local"] as const) {
    it(`describe every tool and argument (${mode})`, async () => {
      const c = await connect(mode);
      try {
        const tools = (await c.client.listTools()).tools;
        assert.ok(tools.length > 0);
        for (const t of tools) {
          assert.ok(t.title, `${t.name}: title`);
          assert.ok((t.description ?? "").length >= 40, `${t.name}: description`);
          assert.ok((t.description ?? "").length <= 4_000, `${t.name}: description too long to review`);
          assert.equal(typeof t.annotations?.readOnlyHint, "boolean", `${t.name}: readOnlyHint`);
          assert.equal(typeof t.annotations?.destructiveHint, "boolean", `${t.name}: destructiveHint`);
          for (const [arg, schema] of Object.entries(t.inputSchema.properties ?? {})) {
            const d = (schema as { description?: string }).description ?? "";
            assert.ok(d.trim().length > 0, `${t.name}.${arg}: no description`);
          }
        }
      } finally {
        await c.close();
      }
    });
  }
});
