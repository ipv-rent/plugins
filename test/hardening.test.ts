import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { claimProfileDir, terminate } from "../src/chrome.js";
import { ApiError, IpvrentClient } from "../src/client.js";
import { ClientRegistry } from "../src/http/clients.js";
import { Keyring } from "../src/http/crypto.js";
import { buildServer, rotationOrigins } from "../src/server.js";
import { checkRotationUrl, LocalRuntime, safe } from "../src/tools.js";
import { VERSION } from "../src/version.js";
import { authorizePage, extractTx, pkce, register, startHosted, submitLogin, TEST_SECRET, tokenRequest, type Hosted } from "./helpers/hosted.js";
import { FULL_KEY, startMockUpstream, type MockUpstream } from "./helpers/mock-upstream.js";

// Hardening of both servers: client registration, metadata documents, the code exchange, rotation
// links, the local browser, Playwright MCP, install commands and error text.

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ipvrent-minor-"));
}

describe("dynamic registration", () => {
  it("gives two identical registrations in the same second different credentials", async () => {
    const registry = new ClientRegistry(new Keyring([TEST_SECRET]));
    const body = { redirect_uris: [CLAUDE], token_endpoint_auth_method: "client_secret_basic", client_name: "Same" };
    const a = registry.register(body, 1_800_000_000);
    const b = registry.register(body, 1_800_000_000);
    assert.notEqual(a.client_id, b.client_id);
    assert.notEqual(a.client_secret, b.client_secret);
    for (const r of [a, b]) {
      const client = await registry.resolve(r.client_id as string, "198.51.100.1");
      assert.ok(client && registry.authenticate(client, r.client_secret as string));
    }
  });
});

describe("metadata documents", () => {
  const doc = (i: number | string) => `https://client.example/c${i}.json`;
  const fetcher = (log: string[]) => async (url: string) => {
    log.push(url);
    return { json: { client_id: url, redirect_uris: ["https://client.example/cb"] }, maxAge: 600 };
  };

  it("are fetched within a budget per caller and in total, and a refusal costs no request", async () => {
    const fetched: string[] = [];
    const registry = new ClientRegistry(new Keyring([TEST_SECRET]), fetcher(fetched), { perIp: 3, total: 5, cacheSize: 100 });
    for (let i = 0; i < 3; i++) assert.ok(await registry.resolve(doc(i), "198.51.100.1"));
    assert.equal(await registry.resolve(doc(3), "198.51.100.1"), null);
    assert.equal(fetched.length, 3);
    // Another caller has a budget of its own, until the total runs out.
    assert.ok(await registry.resolve(doc(4), "198.51.100.2"));
    assert.ok(await registry.resolve(doc(5), "198.51.100.2"));
    assert.equal(await registry.resolve(doc(6), "198.51.100.3"), null);
    assert.equal(fetched.length, 5);
    // A document already looked up is answered from the cache, whatever the budget says.
    assert.ok(await registry.resolve(doc(0), "198.51.100.1"));
    assert.equal(fetched.length, 5);
  });

  it("drop the least recently used document when the cache is full, not the whole cache", async () => {
    const fetched: string[] = [];
    const registry = new ClientRegistry(new Keyring([TEST_SECRET]), fetcher(fetched), { perIp: 100, total: 100, cacheSize: 2 });
    for (const name of ["a", "b", "a", "c", "a", "b"]) await registry.resolve(doc(name), "198.51.100.1");
    assert.deepEqual(fetched, [doc("a"), doc("b"), doc("c"), doc("b")]);
  });
});

describe("the code exchange repeats the redirect_uri it was issued for", () => {
  let up: MockUpstream;
  let h: Hosted;
  before(async () => {
    up = await startMockUpstream();
    h = await startHosted(up.url);
  });
  after(async () => {
    await h.close();
    await up.close();
  });

  async function codeFor(clientId: string, challenge: string, redirectUri?: string): Promise<string> {
    const params: Record<string, string> = { response_type: "code", client_id: clientId, code_challenge: challenge, code_challenge_method: "S256" };
    if (redirectUri) params.redirect_uri = redirectUri;
    const page = await authorizePage(h.base, params);
    assert.equal(page.status, 200);
    const approved = await submitLogin(h.base, extractTx(await page.text()), FULL_KEY);
    return new URL(approved.headers.get("location")!).searchParams.get("code")!;
  }

  it("refuses an exchange without it when the authorization request had it, and does not spend the code", async () => {
    const reg = (await (await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" })).json()) as { client_id: string };
    const { verifier, challenge } = pkce();
    const code = await codeFor(reg.client_id, challenge, CLAUDE);
    const exchange = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id };
    const without = await tokenRequest(h.base, exchange);
    assert.equal(without.status, 400);
    assert.equal(((await without.json()) as { error: string }).error, "invalid_grant");
    const withIt = await tokenRequest(h.base, { ...exchange, redirect_uri: CLAUDE });
    assert.equal(withIt.status, 200);
  });

  it("lets it be left out when the authorization request left it out", async () => {
    const reg = (await (await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" })).json()) as { client_id: string };
    const { verifier, challenge } = pkce();
    const code = await codeFor(reg.client_id, challenge);
    const res = await tokenRequest(h.base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id });
    assert.equal(res.status, 200);
  });
});

describe("rotation links", () => {
  it("are only our token shapes on our https origin", () => {
    const origins = ["https://ipv.rent"];
    for (const ok of [`https://ipv.rent/r/${"a1".repeat(24)}`, "https://ipv.rent/r/0123456789abcdef-profile_7-0a1b2c3d"]) {
      assert.doesNotThrow(() => checkRotationUrl(ok, origins), ok);
    }
    for (const bad of ["https://ipv.rent/r/a%2Fb", "https://ipv.rent/r/..%2Fapi%2Fv1%2Fbalance", "https://ipv.rent/r/abc?next=1", "https://ipv.rent/r/abc#x", "https://ipv.rent/r/"]) {
      assert.throws(() => checkRotationUrl(bad, origins), bad);
    }
  });

  it("never include an internal http origin", () => {
    assert.deepEqual(rotationOrigins("https://ipv.rent/api/v1"), ["https://ipv.rent"]);
    assert.deepEqual(rotationOrigins("http://nginx/api/v1"), []);
    assert.deepEqual(rotationOrigins("http://127.0.0.1:8000/api/v1"), ["http://127.0.0.1:8000"]);
    assert.throws(() => rotationOrigins("https://ipv.rent/api/v1", "http://nginx"), /must be https/);
  });
});

describe("the local browser", () => {
  async function localTools() {
    const runtime = new LocalRuntime();
    const server = buildServer({
      mode: "local",
      client: new IpvrentClient({ apiBase: "http://127.0.0.1:9/api/v1", apiKey: null, channel: "local", missingKeyHint: "no key", rejectedKeyHint: "bad key" }),
      rotationOrigins: ["https://ipv.rent"],
      local: runtime,
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(b);
    const tools = (await client.listTools()).tools;
    await client.close();
    await server.close();
    return tools;
  }

  it("takes no browser binary from a tool call", async () => {
    const tool = (await localTools()).find((t) => t.name === "ipvrent_browser_proxy")!;
    assert.ok(!("chrome_path" in (tool.inputSchema.properties ?? {})));
  });

  it("keeps a profile only in a new, empty or own directory", () => {
    const root = tmpDir();
    try {
      const fresh = claimProfileDir(path.join(root, "fresh"));
      assert.ok(fs.existsSync(path.join(fresh, ".ipvrent-profile")));
      // Chrome writes its files; the next run reuses the directory.
      fs.writeFileSync(path.join(fresh, "Local State"), "{}");
      assert.equal(claimProfileDir(fresh), fresh);

      const empty = path.join(root, "empty");
      fs.mkdirSync(empty);
      assert.equal(claimProfileDir(empty), empty);

      const someone = path.join(root, "someone");
      fs.mkdirSync(path.join(someone, "Default"), { recursive: true });
      fs.writeFileSync(path.join(someone, "Local State"), "{}");
      assert.throws(() => claimProfileDir(someone), (e: unknown) => e instanceof ApiError && e.code === "bad_profile_dir");
      assert.ok(!fs.existsSync(path.join(someone, ".ipvrent-profile")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses the everyday Chrome profile even where it does not exist yet", { skip: process.platform !== "linux" }, () => {
    const config = tmpDir();
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = config;
    try {
      for (const dir of ["google-chrome", "google-chrome/Default", "chromium"]) {
        assert.throws(() => claimProfileDir(path.join(config, dir)), (e: unknown) => e instanceof ApiError && e.code === "bad_profile_dir", dir);
      }
      assert.ok(!fs.existsSync(path.join(config, "google-chrome")));
    } finally {
      if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved;
      fs.rmSync(config, { recursive: true, force: true });
    }
  });
});

describe("Playwright MCP", () => {
  it("is never handed the proxy password on a command line", async () => {
    const up = await startMockUpstream();
    const runtime = new LocalRuntime();
    const server = buildServer({
      mode: "local",
      client: new IpvrentClient({ apiBase: up.url, apiKey: FULL_KEY, channel: "local", missingKeyHint: "no key", rejectedKeyHint: "bad key" }),
      rotationOrigins: ["https://ipv.rent"],
      local: runtime,
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(b);
    try {
      const res = (await client.callTool({ name: "ipvrent_playwright_proxy", arguments: { package_id: 7 } })) as { content: { text: string }[]; isError?: boolean };
      assert.notEqual(res.isError, true, res.content[0]?.text);
      const out = JSON.parse(res.content[0]!.text) as Record<string, unknown>;
      assert.equal(out.playwright_mcp_flag, undefined);
      assert.match(String(out.playwright_mcp), /--config/);
      assert.ok(!String(out.playwright_mcp).includes("p%40ss"));
    } finally {
      await client.close();
      await server.close();
      await up.close();
    }
  });
});

describe("install commands", () => {
  it("name this release's tag wherever the helper is installed from GitHub", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };
    assert.equal(pkg.version, VERSION);
    const files = [
      "README.md",
      ...["docs", "plugin/skills", "claude-ai"].flatMap((d) =>
        (fs.readdirSync(path.join(ROOT, d), { recursive: true }) as string[]).filter((f) => f.endsWith(".md")).map((f) => path.join(d, f)),
      ),
    ];
    let seen = 0;
    for (const f of files) {
      for (const m of fs.readFileSync(path.join(ROOT, f), "utf8").matchAll(/github:ipv-rent\/plugins(#[^\s"'`]*)?/g)) {
        seen++;
        assert.equal(m[1], `#v${VERSION}`, `${f}: ${m[0]}`);
      }
    }
    assert.ok(seen >= 5, `only ${seen} install commands found`);
  });
});

describe("unexpected errors", () => {
  it("reach the user as a neutral sentence; a user-facing error keeps its words", async () => {
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      const fault = await safe(async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
      });
      assert.equal(fault.isError, true);
      assert.equal(fault.content[0]!.text, "Something went wrong. Try again in a minute.");
      assert.equal(logged.length, 1);
      const told = await safe(async () => {
        throw new ApiError(0, "chrome_not_found", "Chrome was not found.");
      });
      assert.equal(told.content[0]!.text, "Chrome was not found.");
      assert.equal(logged.length, 1);
    } finally {
      console.error = original;
    }
  });
});

describe("stopping the browser", { skip: process.platform === "win32" }, () => {
  it("stops a running process", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" });
    await once(child, "spawn");
    const exited = once(child, "exit");
    terminate(child);
    const [, signal] = await exited;
    assert.equal(signal, "SIGTERM");
  });

  it("sends no signal once the process has exited: its pid may belong to someone else by now", async () => {
    const child = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });
    await once(child, "exit");
    const calls: unknown[] = [];
    const original = process.kill;
    process.kill = ((...args: unknown[]) => {
      calls.push(args);
      return true;
    }) as typeof process.kill;
    try {
      terminate(child);
    } finally {
      process.kill = original;
    }
    assert.deepEqual(calls, []);
  });
});
