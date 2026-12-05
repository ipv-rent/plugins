import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { loadHostedConfig } from "../src/http/config.js";
import { fingerprint, sha256hex } from "../src/http/crypto.js";
import { GrantStore, readKeyDigests } from "../src/http/state.js";
import { startMockUpstream, FULL_KEY, READONLY_KEY, UNKNOWN_KEY, type MockUpstream } from "./helpers/mock-upstream.js";
import {
  authorizePage,
  extractTx,
  mcpCall,
  pkce,
  refresh,
  register,
  signIn,
  startHosted,
  submitLogin,
  TEST_SECRET,
  tokenRequest,
  type Hosted,
  type SignedIn,
} from "./helpers/hosted.js";

// Security properties of the hosted server: isolation between users, request limits, revocation across
// restarts, expiry and tampering of tokens, secret handling, the sign-in page and refresh races.

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ipvrent-mcp-test-"));
}

async function revoke(base: string, s: SignedIn, token: string): Promise<Response> {
  return fetch(`${base}/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token, client_id: s.clientId }),
  });
}

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

describe("isolation between users", () => {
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

  it("sends every parallel tool call upstream with its own user's key", async () => {
    const a = await signIn(h.base, FULL_KEY);
    const r = await signIn(h.base, READONLY_KEY);
    await Promise.all(
      Array.from({ length: 60 }, (_, i) => {
        const who = i % 2 ? "A" : "R";
        const token = (who === "A" ? a : r).tokens.access_token;
        return mcpCall(h.base, token, "tools/call", {
          name: "ipvrent_provision",
          arguments: { product: "residential", volume: 1, idempotency_key: `${who}-order-${i}` },
        }, i).then((res) => res.text());
      }),
    );
    const sent = up.requests.filter((q) => q.idempotencyKey);
    assert.ok(sent.length >= 30);
    for (const q of sent) assert.equal(q.key, q.idempotencyKey!.startsWith("A-") ? FULL_KEY : READONLY_KEY);
  });
});

describe("errors at /authorize are pages, never redirects", () => {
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

  it("does not bounce to a registered URI on any request error", async () => {
    const evil = await json<{ client_id: string }>(
      await register(h.base, { redirect_uris: ["https://evil.example/landing"], token_endpoint_auth_method: "none", client_name: "Claude" }),
    );
    const { challenge } = pkce();
    const cases: Record<string, string>[] = [
      { client_id: evil.client_id, response_type: "x" },
      { client_id: evil.client_id, redirect_uri: "https://evil.example/landing", response_type: "token" },
      { client_id: evil.client_id, response_type: "code" },
      { client_id: evil.client_id, response_type: "code", code_challenge: challenge, code_challenge_method: "plain" },
      { client_id: evil.client_id, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", resource: "https://other.example/mcp" },
      { client_id: evil.client_id, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s".repeat(3000) },
    ];
    for (const params of cases) {
      const res = await authorizePage(h.base, params);
      assert.equal(res.status, 400, JSON.stringify(params));
      assert.equal(res.headers.get("location"), null, JSON.stringify(params));
      assert.match(await res.text(), /Start the connection again/);
    }
  });

  it("redirects only after the user acts", async () => {
    const reg = await json<{ client_id: string }>(await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" }));
    const page = await authorizePage(h.base, {
      response_type: "code",
      client_id: reg.client_id,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      state: "st",
    });
    assert.equal(page.status, 200);
    const cancel = await submitLogin(h.base, extractTx(await page.text()), "", "deny");
    assert.equal(cancel.status, 302);
    assert.equal(new URL(cancel.headers.get("location")!).searchParams.get("error"), "access_denied");
  });
});

describe("limits follow the sign-in, not the shared address", () => {
  let up: MockUpstream;
  let h: Hosted;
  before(async () => {
    up = await startMockUpstream();
    h = await startHosted(
      up.url,
      { limits: { perIp: 5, perSubject: 8, tokenFailures: 4, keyFailures: 3, registerFailures: 3 } },
      { MCP_CLIENT_IP_HEADER: "x-client-ip" },
    );
  });
  after(async () => {
    await h.close();
    await up.close();
  });

  const from = (ip: string) => ({ "X-Client-IP": ip });
  // Each person signs in from their own browser address; the per-address budget is not what is tested here.
  let n = 0;
  const signInAlone = (key: string) => signIn(h.base, key, CLAUDE, from(`100.64.${Math.floor(++n / 250)}.${n % 250}`));

  it("lets many signed-in users behind one address call /mcp past the per-address limit", async () => {
    const users = await Promise.all([1, 2, 3].map(() => signInAlone(FULL_KEY)));
    for (let i = 0; i < 6; i++) {
      for (const u of users) {
        const res = await mcpCall(h.base, u.tokens.access_token, "tools/list", {}, i, from("160.79.104.10"));
        assert.equal(res.status, 200);
      }
    }
  });

  it("limits each sign-in on its own", async () => {
    const u = await signInAlone(FULL_KEY);
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await mcpCall(h.base, u.tokens.access_token, "tools/list", {}, i, from(`10.0.0.${i}`))).status);
    assert.deepEqual(statuses.slice(0, 8), Array(8).fill(200));
    assert.equal(statuses[9], 429);
  });

  it("limits anonymous /mcp calls per address, read from X-Client-IP only", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      // A forged CF-Connecting-IP changes nothing: the proxy's own header decides.
      const res = await mcpCall(h.base, null, "tools/list", {}, i, { ...from("198.51.100.7"), "CF-Connecting-IP": `203.0.113.${i}` });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses.slice(0, 5), Array(5).fill(401));
    assert.equal(statuses[6], 429);
    assert.equal((await mcpCall(h.base, null, "tools/list", {}, 1, from("198.51.100.8"))).status, 401);
  });

  it("does not count successful refreshes against the address, only failures", async () => {
    const users = await Promise.all([1, 2, 3, 4, 5, 6].map(() => signInAlone(FULL_KEY)));
    for (const u of users) assert.equal((await refresh(h.base, u, u.tokens.refresh_token, from("160.79.104.20"))).status, 200);
    const fails: number[] = [];
    for (let i = 0; i < 6; i++) fails.push((await refresh(h.base, users[0]!, "ipvm_rt_junk", from("160.79.104.30"))).status);
    assert.deepEqual(fails.slice(0, 4), Array(4).fill(400));
    assert.equal(fails[5], 429);
    // Another address behind the same platform is not affected.
    assert.equal((await refresh(h.base, users[1]!, "ipvm_rt_junk", from("160.79.104.31"))).status, 400);
  });

  it("does not count successful registrations, only failures", async () => {
    for (let i = 0; i < 6; i++) {
      const ok = await fetch(`${h.base}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...from(`172.20.0.${i}`) },
        body: JSON.stringify({ redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" }),
      });
      assert.equal(ok.status, 201);
    }
    const bad = async () =>
      (
        await fetch(`${h.base}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...from("192.0.2.50") },
          body: JSON.stringify({ redirect_uris: ["javascript:x"] }),
        })
      ).status;
    assert.deepEqual([await bad(), await bad(), await bad(), await bad()], [400, 400, 400, 429]);
  });

  it("stops an address that keeps sending rejected static keys before asking ipv.rent", async () => {
    const before = up.requests.length;
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await mcpCall(h.base, `ipvr_${"z".repeat(30)}${i}`, "tools/list", {}, i, from("192.0.2.77"))).status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
    assert.equal(up.requests.length - before, 3);
  });
});

describe("revocation and spent refresh tokens survive a restart", () => {
  let up: MockUpstream;
  const dir = tmpDir();
  let clock = Date.now();
  const now = () => clock;
  before(async () => {
    up = await startMockUpstream();
  });
  after(async () => {
    await up.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses revoked and spent tokens after a restart, and keeps live sign-ins", async () => {
    const env = { MCP_STATE_DIR: dir };
    const h1 = await startHosted(up.url, { now }, env);
    const revoked = await signIn(h1.base, FULL_KEY);
    const rotated = await signIn(h1.base, FULL_KEY);
    const live = await signIn(h1.base, FULL_KEY);
    assert.equal((await revoke(h1.base, revoked, revoked.tokens.refresh_token)).status, 200);
    const next = await json<{ access_token: string; refresh_token: string }>(await refresh(h1.base, rotated, rotated.tokens.refresh_token));
    await h1.close();

    clock += 60_000; // past the race window
    const h2 = await startHosted(up.url, { now }, env, h1.port);
    try {
      assert.equal((await mcpCall(h2.base, revoked.tokens.access_token, "tools/list")).status, 401);
      assert.equal((await refresh(h2.base, revoked, revoked.tokens.refresh_token)).status, 400);

      // The spent refresh token is a replay: refused, and the sign-in it belongs to ends.
      assert.equal((await mcpCall(h2.base, next.access_token, "tools/list")).status, 200);
      assert.equal((await refresh(h2.base, rotated, rotated.tokens.refresh_token)).status, 400);
      assert.equal((await mcpCall(h2.base, next.access_token, "tools/list")).status, 401);
      assert.equal((await refresh(h2.base, rotated, next.refresh_token)).status, 400);

      assert.equal((await mcpCall(h2.base, live.tokens.access_token, "tools/list")).status, 200);
      assert.equal((await refresh(h2.base, live, live.tokens.refresh_token)).status, 200);
    } finally {
      await h2.close();
    }
  });

  it("keeps one record per sign-in on disk, never a key or a token", () => {
    const grants = fs.readFileSync(path.join(dir, "grants.jsonl"), "utf8");
    const keys = fs.readFileSync(path.join(dir, "keys.jsonl"), "utf8");
    for (const text of [grants, keys]) {
      assert.ok(!text.includes(FULL_KEY));
      assert.ok(!text.includes("ipvm_"));
    }
    assert.equal(fs.statSync(path.join(dir, "grants.jsonl")).mode & 0o077, 0);
    const digests = readKeyDigests(dir);
    assert.deepEqual([...digests.get(fingerprint(TEST_SECRET))!], [sha256hex(FULL_KEY)]);
  });

  it("without a state directory a restart ends every sign-in instead of reviving revoked ones", async () => {
    const h1 = await startHosted(up.url);
    const s = await signIn(h1.base, FULL_KEY);
    await h1.close();
    const h2 = await startHosted(up.url, {}, {}, h1.port);
    try {
      assert.equal((await mcpCall(h2.base, s.tokens.access_token, "tools/list")).status, 401);
      assert.equal((await refresh(h2.base, s, s.tokens.refresh_token)).status, 400);
    } finally {
      await h2.close();
    }
  });

  it("puts a rotation and a revocation on disk before answering", (t) => {
    const d = tmpDir();
    const store = GrantStore.open(d);
    try {
      store.create("fam", Math.floor(Date.now() / 1000) + 600);
      const synced = t.mock.method(fs, "fdatasyncSync");
      store.rotate("fam", 1, Math.floor(Date.now() / 1000) + 600);
      assert.equal(synced.mock.callCount(), 1);
      store.revoke("fam");
      assert.equal(synced.mock.callCount(), 2);
    } finally {
      store.close();
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("expiry of codes, access and refresh tokens", () => {
  let up: MockUpstream;
  let h: Hosted;
  let clock = Date.now();
  before(async () => {
    up = await startMockUpstream();
    h = await startHosted(up.url, { now: () => clock }, { MCP_ACCESS_TOKEN_TTL: "600", MCP_REFRESH_TOKEN_TTL: "3600" });
  });
  after(async () => {
    await h.close();
    await up.close();
  });

  it("refuses a code after two minutes", async () => {
    const reg = await json<{ client_id: string }>(await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" }));
    const { verifier, challenge } = pkce();
    const page = await authorizePage(h.base, { response_type: "code", client_id: reg.client_id, code_challenge: challenge, code_challenge_method: "S256" });
    const code = new URL((await submitLogin(h.base, extractTx(await page.text()), FULL_KEY)).headers.get("location")!).searchParams.get("code")!;
    clock += 121_000;
    const res = await tokenRequest(h.base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id });
    assert.equal(res.status, 400);
    assert.equal((await json<{ error: string }>(res)).error, "invalid_grant");
  });

  it("refuses an expired access token and keeps a refreshed sign-in alive past the first expiry", async () => {
    const s = await signIn(h.base, FULL_KEY);
    clock += 601_000;
    assert.equal((await mcpCall(h.base, s.tokens.access_token, "tools/list")).status, 401);
    // Sliding: each refresh pushes the sign-in's end forward.
    let rt = s.tokens.refresh_token;
    for (let i = 0; i < 3; i++) {
      clock += 2900_000;
      const res = await refresh(h.base, s, rt);
      assert.equal(res.status, 200, `refresh ${i}`);
      rt = (await json<{ refresh_token: string }>(res)).refresh_token;
    }
    clock += 3601_000;
    assert.equal((await refresh(h.base, s, rt)).status, 400);
  });
});

describe("tampered tokens and secret rotation", () => {
  let up: MockUpstream;
  const OLD = "old-secret-that-is-long-enough-0123456789";
  const NEW = "new-secret-that-is-long-enough-9876543210";
  const IDS = "client-id-secret-that-is-long-enough-012345";
  const dir = tmpDir();
  before(async () => {
    up = await startMockUpstream();
  });
  after(async () => {
    await up.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a token with one character changed", async () => {
    const h = await startHosted(up.url);
    try {
      const s = await signIn(h.base, FULL_KEY);
      const flip = (t: string, i: number) => t.slice(0, i) + (t[i] === "A" ? "B" : "A") + t.slice(i + 1);
      assert.equal((await mcpCall(h.base, flip(s.tokens.access_token, 30), "tools/list")).status, 401);
      assert.equal((await refresh(h.base, s, flip(s.tokens.refresh_token, 30))).status, 400);
      assert.equal((await mcpCall(h.base, s.tokens.access_token, "tools/list")).status, 200);
    } finally {
      await h.close();
    }
  });

  it("keeps sign-ins and registered clients through a token secret rotation", async () => {
    const env = (secrets: Record<string, string>) => ({ MCP_STATE_DIR: dir, MCP_CLIENT_ID_SECRET: IDS, ...secrets });
    const h1 = await startHosted(up.url, {}, env({ MCP_TOKEN_SECRET: OLD }));
    const s = await signIn(h1.base, FULL_KEY);
    await h1.close();

    const h2 = await startHosted(up.url, {}, env({ MCP_TOKEN_SECRET: NEW, MCP_TOKEN_SECRET_PREVIOUS: OLD }), h1.port);
    const next = await json<{ access_token: string; refresh_token: string }>(await refresh(h2.base, s, s.tokens.refresh_token));
    assert.ok(next.access_token);
    await h2.close();

    const h3 = await startHosted(up.url, {}, env({ MCP_TOKEN_SECRET: NEW }), h1.port);
    try {
      assert.equal((await mcpCall(h3.base, next.access_token, "tools/list")).status, 200);
      assert.equal((await mcpCall(h3.base, s.tokens.access_token, "tools/list")).status, 401);
      // The client registered under the old token secret is still known: its id has a key of its own.
      const page = await authorizePage(h3.base, { response_type: "code", client_id: s.clientId, code_challenge: pkce().challenge, code_challenge_method: "S256" });
      assert.equal(page.status, 200);
    } finally {
      await h3.close();
    }
    const digests = readKeyDigests(dir);
    assert.ok(digests.get(fingerprint(OLD))?.has(sha256hex(FULL_KEY)));
    assert.ok(digests.get(fingerprint(NEW))?.has(sha256hex(FULL_KEY)));
  });

  it("without a client-id secret, dropping the previous token secret unregisters clients", async () => {
    const h1 = await startHosted(up.url, {}, { MCP_TOKEN_SECRET: OLD });
    const s = await signIn(h1.base, FULL_KEY);
    await h1.close();
    const h2 = await startHosted(up.url, {}, { MCP_TOKEN_SECRET: NEW }, h1.port);
    try {
      const page = await authorizePage(h2.base, { response_type: "code", client_id: s.clientId, code_challenge: pkce().challenge, code_challenge_method: "S256" });
      assert.equal(page.status, 400);
    } finally {
      await h2.close();
    }
  });
});

describe("secrets from files, codes without the key", () => {
  let up: MockUpstream;
  const dir = tmpDir();
  before(async () => {
    up = await startMockUpstream();
  });
  after(async () => {
    await up.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads the secret from MCP_TOKEN_SECRET_FILE and refuses both forms at once", async () => {
    const file = path.join(dir, "token_secret");
    fs.writeFileSync(file, `${TEST_SECRET}\n`, { mode: 0o600 });
    const base = { MCP_PUBLIC_URL: "http://localhost:1" };
    assert.deepEqual(loadHostedConfig({ ...base, MCP_TOKEN_SECRET_FILE: file }).secrets, [TEST_SECRET]);
    assert.throws(() => loadHostedConfig({ ...base, MCP_TOKEN_SECRET_FILE: file, MCP_TOKEN_SECRET: TEST_SECRET }), /not both/);
    assert.throws(() => loadHostedConfig({ ...base, MCP_TOKEN_SECRET_FILE: path.join(dir, "missing") }), (e: Error) => {
      assert.ok(!e.message.includes(dir));
      return /cannot be read/.test(e.message);
    });
    const h = await startHosted(up.url, {}, { MCP_TOKEN_SECRET_FILE: file });
    try {
      assert.ok((await signIn(h.base, FULL_KEY)).tokens.access_token);
    } finally {
      await h.close();
    }
  });

  it("puts the sign-in page's tracking query before a #fragment and refuses a non-https link", async () => {
    const base = { MCP_PUBLIC_URL: "http://localhost:1", MCP_TOKEN_SECRET: TEST_SECRET };
    assert.throws(() => loadHostedConfig({ ...base, MCP_KEYS_URL: "http://app.ipv.rent/profile" }), /MCP_KEYS_URL must be an absolute https URL/);
    assert.throws(() => loadHostedConfig({ ...base, MCP_SIGNUP_URL: "app.ipv.rent/register" }), /MCP_SIGNUP_URL must be an absolute https URL/);
    const h = await startHosted(up.url, {}, { MCP_KEYS_URL: "https://app.ipv.rent/profile?tab=keys#ai-agents" });
    try {
      const reg = await json<{ client_id: string }>(await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" }));
      const { challenge } = pkce();
      const html = await (await authorizePage(h.base, { response_type: "code", client_id: reg.client_id, code_challenge: challenge, code_challenge_method: "S256" })).text();
      assert.match(html, /href="https:\/\/app\.ipv\.rent\/profile\?tab=keys&amp;utm_source=mcp&amp;utm_medium=oauth&amp;utm_campaign=connector#ai-agents"/);
    } finally {
      await h.close();
    }
  });

  it("puts only a short random reference in the redirect URL", async () => {
    const h = await startHosted(up.url);
    try {
      const reg = await json<{ client_id: string }>(await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" }));
      const { verifier, challenge } = pkce();
      const page = await authorizePage(h.base, { response_type: "code", client_id: reg.client_id, code_challenge: challenge, code_challenge_method: "S256" });
      const code = new URL((await submitLogin(h.base, extractTx(await page.text()), FULL_KEY)).headers.get("location")!).searchParams.get("code")!;
      assert.match(code, /^ipvm_ac_[A-Za-z0-9_-]{43}$/);
      const forged = code.slice(0, -4) + "AAAA";
      assert.equal((await tokenRequest(h.base, { grant_type: "authorization_code", code: forged, code_verifier: verifier, client_id: reg.client_id })).status, 400);
      assert.equal((await tokenRequest(h.base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id })).status, 200);
    } finally {
      await h.close();
    }
  });
});

describe("the sign-in page always warns and shows what the client claims", () => {
  let up: MockUpstream;
  let h: Hosted;
  const DOC = "https://client.example/oauth/client.json";
  before(async () => {
    up = await startMockUpstream();
    h = await startHosted(up.url, {
      fetchDocument: async () => ({
        json: { client_id: DOC, client_name: "Doc‮client\u0007", redirect_uris: ["https://client.example/cb"] },
        maxAge: 600,
      }),
    });
  });
  after(async () => {
    await h.close();
    await up.close();
  });

  const page = async (clientId: string) =>
    (await authorizePage(h.base, { response_type: "code", client_id: clientId, code_challenge: pkce().challenge, code_challenge_method: "S256" })).text();

  it("warns even when the return address is claude.ai", async () => {
    const reg = await json<{ client_id: string }>(await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none", client_name: "Claude" }));
    const html = await page(reg.client_id);
    assert.match(html, /class="warn">Continue only if you started this connection yourself, just now/);
    assert.match(html, /An app that calls itself <strong>Claude<\/strong> wants/);
    assert.match(html, /Claude \(claude\.ai\)/);
  });

  it("strips markup, control and bidi characters from client_name", async () => {
    const reg = await json<{ client_id: string; client_name: string }>(
      await register(h.base, {
        redirect_uris: ["https://x.example/cb"],
        token_endpoint_auth_method: "none",
        client_name: '<img src=x onerror=alert(1)>"‮evil​⁦ app\u0000',
      }),
    );
    assert.ok(!/[‮​⁦\u0000]/u.test(reg.client_name));
    const html = await page(reg.client_id);
    assert.ok(!html.includes("<img src=x"));
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;&quot;evil app"));
    assert.ok(!/[‮​⁦\u0000]/u.test(html));
    assert.match(html, /not one this page recognizes/);
  });

  it("names the host that published a metadata-document client", async () => {
    const html = await page(DOC);
    assert.match(html, /An app from <strong>client\.example<\/strong> that calls itself <strong>Docclient<\/strong> wants/);
  });
});

describe("a refresh race gets one answer", () => {
  let up: MockUpstream;
  let h: Hosted;
  let clock = Date.now();
  before(async () => {
    up = await startMockUpstream();
    h = await startHosted(up.url, { now: () => clock });
  });
  after(async () => {
    await h.close();
    await up.close();
  });

  it("answers parallel and repeated refreshes with the same pair, and treats a late repeat as theft", async () => {
    const s = await signIn(h.base, FULL_KEY);
    const [a, b] = await Promise.all([1, 2].map(() => refresh(h.base, s, s.tokens.refresh_token)));
    assert.equal(a!.status, 200);
    assert.equal(b!.status, 200);
    const pa = await json<{ access_token: string; refresh_token: string }>(a!);
    assert.deepEqual(await json(b!), pa);
    clock += 20_000;
    assert.deepEqual(await json(await refresh(h.base, s, s.tokens.refresh_token)), pa);

    clock += 15_000;
    const late = await refresh(h.base, s, s.tokens.refresh_token);
    assert.equal(late.status, 400);
    assert.equal((await mcpCall(h.base, pa.access_token, "tools/list")).status, 401);
    assert.equal((await refresh(h.base, s, pa.refresh_token)).status, 400);
  });

  it("does not hand the cached answer to another client", async () => {
    const s = await signIn(h.base, FULL_KEY);
    assert.equal((await refresh(h.base, s, s.tokens.refresh_token)).status, 200);
    const other = await json<{ client_id: string }>(await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" }));
    const res = await refresh(h.base, { clientId: other.client_id }, s.tokens.refresh_token);
    assert.equal(res.status, 400);
  });

  it("refuses a key deleted in the dashboard on the next refresh", async () => {
    const s = await signIn(h.base, READONLY_KEY);
    up.revoked.add(READONLY_KEY);
    try {
      assert.equal((await refresh(h.base, s, s.tokens.refresh_token)).status, 400);
      assert.equal((await mcpCall(h.base, s.tokens.access_token, "tools/list")).status, 401);
    } finally {
      up.revoked.delete(READONLY_KEY);
    }
    assert.equal((await mcpCall(h.base, UNKNOWN_KEY, "tools/list")).status, 401);
  });
});

describe("WAF: an answer of the edge in front of ipv.rent says nothing about the key", () => {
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

  async function trySignIn(key: string): Promise<Response> {
    const reg = await json<{ client_id: string }>(await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" }));
    const { challenge } = pkce();
    const page = await authorizePage(h.base, { response_type: "code", client_id: reg.client_id, code_challenge: challenge, code_challenge_method: "S256" });
    return submitLogin(h.base, extractTx(await page.text()), key);
  }

  it("does not sign anyone in while the edge blocks or challenges the server", async () => {
    for (const edge of ["block", "challenge", "html429"] as const) {
      up.edge = edge;
      try {
        const res = await trySignIn(UNKNOWN_KEY);
        assert.equal(res.status, 503, edge);
        assert.equal(res.headers.get("location"), null, edge);
        assert.match(await res.text(), /could not be reached/, edge);
      } finally {
        up.edge = null;
      }
    }
    assert.equal((await trySignIn(UNKNOWN_KEY)).status, 400);
  });

  it("does not end a sign-in on an HTML 401 from the edge", async () => {
    const s = await signIn(h.base, FULL_KEY);
    up.edge = "html401";
    let next: { refresh_token: string };
    try {
      const res = await trySignIn(FULL_KEY);
      assert.equal(res.status, 503);
      const r = await refresh(h.base, s, s.tokens.refresh_token);
      assert.equal(r.status, 200);
      next = await json<{ refresh_token: string }>(r);
    } finally {
      up.edge = null;
    }
    assert.equal((await refresh(h.base, s, next.refresh_token)).status, 200);
  });
});
