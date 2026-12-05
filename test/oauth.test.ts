import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startMockUpstream, FULL_KEY, READONLY_KEY, UNKNOWN_KEY, type MockUpstream } from "./helpers/mock-upstream.js";
import {
  authorizePage,
  extractTx,
  mcpCall,
  pkce,
  register,
  signIn,
  startHosted,
  submitLogin,
  tokenRequest,
  type Hosted,
} from "./helpers/hosted.js";

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";

describe("hosted OAuth + MCP", () => {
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

  it("publishes protected resource and authorization server metadata", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const prm = (await (await fetch(h.base + path)).json()) as Record<string, unknown>;
      assert.equal(prm.resource, `${h.base}/mcp`);
      assert.deepEqual(prm.authorization_servers, [h.base]);
    }
    const as = (await (await fetch(`${h.base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    assert.equal(as.issuer, h.base);
    assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
    assert.equal(as.client_id_metadata_document_supported, true);
    assert.equal(as.authorization_response_iss_parameter_supported, true);
    assert.ok((as.token_endpoint_auth_methods_supported as string[]).includes("none"));
    assert.equal(as.registration_endpoint, `${h.base}/register`);
  });

  it("answers 401 with WWW-Authenticate pointing at the resource metadata", async () => {
    const res = await mcpCall(h.base, null, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(res.status, 401);
    const www = res.headers.get("www-authenticate") ?? "";
    assert.match(www, /^Bearer /);
    assert.match(www, new RegExp(`resource_metadata="${h.base}/.well-known/oauth-protected-resource/mcp"`));
    assert.match(www, /scope="ipvrent"/);

    const bad = await mcpCall(h.base, "ipvm_at_garbage", "tools/list");
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
  });

  it("lists the tools without a sign-in, and nothing else", async () => {
    const res = await mcpCall(h.base, null, "tools/list", {}, 7);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { id: number; result: { tools: { name: string; description?: string }[] } };
    assert.equal(body.id, 7);
    const names = body.result.tools.map((t) => t.name);
    assert.ok(names.includes("ipvrent_account") && names.includes("ipvrent_provision"), names.join(","));
    assert.ok(body.result.tools.every((t) => (t.description ?? "").length > 0));

    // Every other method still asks for a sign-in, and a bad token is never treated as anonymous.
    const call = await mcpCall(h.base, null, "tools/call", { name: "ipvrent_account", arguments: {} });
    assert.equal(call.status, 401);
    assert.equal((await mcpCall(h.base, "ipvm_at_garbage", "tools/list")).status, 401);
    const batch = await fetch(`${h.base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
    });
    assert.equal(batch.status, 401);
    const big = await fetch(`${h.base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(5000) } }),
    });
    assert.equal(big.status, 401);
  });

  it("runs the full flow: register, authorize with PKCE, exchange, call a tool, refresh", async () => {
    const reg = await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none", client_name: "Claude" });
    assert.equal(reg.status, 201);
    const client = (await reg.json()) as { client_id: string; client_secret?: string };
    assert.ok(client.client_id.startsWith("ipvc_"));
    assert.equal(client.client_secret, undefined);

    const { verifier, challenge } = pkce();
    const page = await authorizePage(h.base, {
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: CLAUDE,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "xyz",
      resource: `${h.base}/mcp`,
    });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Claude \(claude\.ai\)/);
    assert.match(html, /utm_source=mcp/);
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);

    const approved = await submitLogin(h.base, extractTx(html), FULL_KEY);
    assert.equal(approved.status, 302);
    const loc = new URL(approved.headers.get("location")!);
    assert.equal(loc.origin + loc.pathname, CLAUDE);
    assert.equal(loc.searchParams.get("state"), "xyz");
    assert.equal(loc.searchParams.get("iss"), h.base);
    const code = loc.searchParams.get("code")!;
    assert.ok(code.startsWith("ipvm_ac_"));
    assert.ok(!code.includes(FULL_KEY));

    const tokRes = await tokenRequest(h.base, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: client.client_id,
      redirect_uri: CLAUDE,
      resource: `${h.base}/mcp`,
    });
    assert.equal(tokRes.status, 200);
    assert.equal(tokRes.headers.get("cache-control"), "no-store");
    const tokens = (await tokRes.json()) as { access_token: string; refresh_token: string; token_type: string; expires_in: number };
    assert.equal(tokens.token_type, "Bearer");
    assert.ok(tokens.access_token.startsWith("ipvm_at_"));
    assert.ok(tokens.refresh_token.startsWith("ipvm_rt_"));

    // A tool call with the token reaches the mock upstream with the user's key.
    const before = up.requests.length;
    const call = await mcpCall(h.base, tokens.access_token, "tools/call", { name: "ipvrent_account", arguments: {} });
    assert.equal(call.status, 200);
    const result = (await call.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    assert.notEqual(result.result.isError, true);
    assert.match(result.result.content[0]!.text, /12\.50/);
    const sent = up.requests.slice(before);
    assert.ok(sent.length >= 2);
    assert.ok(sent.every((r) => r.key === FULL_KEY));

    // Refresh rotates the refresh token.
    const ref = await tokenRequest(h.base, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    assert.equal(ref.status, 200);
    const next = (await ref.json()) as { access_token: string; refresh_token: string };
    assert.notEqual(next.refresh_token, tokens.refresh_token);
    // Within the race window a repeat gets the same answer and does not end the sign-in.
    const reuse = await tokenRequest(h.base, { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    assert.equal(reuse.status, 200);
    assert.deepEqual(await reuse.json(), next);
    const stillOk = await mcpCall(h.base, next.access_token, "tools/list");
    assert.equal(stillOk.status, 200);

    // The code is single use, and replaying it ends every token issued from it.
    const again = await tokenRequest(h.base, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: client.client_id,
      redirect_uri: CLAUDE,
    });
    assert.equal(again.status, 400);
    assert.equal(((await again.json()) as { error: string }).error, "invalid_grant");
    assert.equal((await mcpCall(h.base, next.access_token, "tools/list")).status, 401);
  });

  it("refuses a wrong code_verifier without burning the code", async () => {
    const reg = (await (await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" })).json()) as { client_id: string };
    const { verifier, challenge } = pkce();
    const page = await authorizePage(h.base, {
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: CLAUDE,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const approved = await submitLogin(h.base, extractTx(await page.text()), FULL_KEY);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const wrong = await tokenRequest(h.base, {
      grant_type: "authorization_code",
      code,
      code_verifier: pkce().verifier,
      client_id: reg.client_id,
    });
    assert.equal(wrong.status, 400);
    assert.equal(((await wrong.json()) as { error: string }).error, "invalid_grant");
    const right = await tokenRequest(h.base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: CLAUDE });
    assert.equal(right.status, 200);
  });

  it("refuses a redirect_uri that was not registered, at authorize and at token", async () => {
    const reg = (await (await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" })).json()) as { client_id: string };
    const { verifier, challenge } = pkce();
    const evil = await authorizePage(h.base, {
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: "https://evil.example/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    assert.equal(evil.status, 400);
    assert.equal(evil.headers.get("location"), null);

    const page = await authorizePage(h.base, {
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: CLAUDE,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const approved = await submitLogin(h.base, extractTx(await page.text()), FULL_KEY);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const mismatch = await tokenRequest(h.base, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      redirect_uri: "https://evil.example/callback",
    });
    assert.equal(mismatch.status, 400);
  });

  it("lets a loopback redirect use any port, and refuses plain PKCE and a foreign resource", async () => {
    const reg = (await (await register(h.base, { redirect_uris: ["http://localhost/callback"], token_endpoint_auth_method: "none" })).json()) as {
      client_id: string;
    };
    const { challenge } = pkce();
    const ok = await authorizePage(h.base, {
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: "http://localhost:45123/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /an app on this computer/);

    const plain = await authorizePage(h.base, {
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: "http://localhost:45123/callback",
      code_challenge: challenge,
      code_challenge_method: "plain",
      state: "s",
    });
    // Errors are shown on a page, never sent to the redirect URI (see security.test.ts).
    assert.equal(plain.status, 400);
    assert.equal(plain.headers.get("location"), null);

    const foreign = await authorizePage(h.base, {
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: "http://localhost:45123/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "https://other.example/mcp",
    });
    assert.equal(foreign.status, 400);
    assert.equal(foreign.headers.get("location"), null);
  });

  it("refuses bad registrations", async () => {
    for (const uris of [["javascript:alert(1)"], ["http://evil.example/cb"], ["https://a.example/cb#frag"], []]) {
      const res = await register(h.base, { redirect_uris: uris, token_endpoint_auth_method: "none" });
      assert.equal(res.status, 400, JSON.stringify(uris));
    }
    const cursor = await register(h.base, { redirect_uris: ["cursor://anysphere.cursor-mcp/oauth/callback"], token_endpoint_auth_method: "none" });
    assert.equal(cursor.status, 201);
  });

  it("rejects a forged client_id", async () => {
    const reg = (await (await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" })).json()) as { client_id: string };
    const forged = reg.client_id.replace(/\.[^.]+$/, ".AAAA");
    const page = await authorizePage(h.base, { response_type: "code", client_id: forged, code_challenge: pkce().challenge, code_challenge_method: "S256" });
    assert.equal(page.status, 400);
  });

  it("keeps the sign-in page on an invalid key and returns access_denied on cancel", async () => {
    const reg = (await (await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" })).json()) as { client_id: string };
    const page = await authorizePage(h.base, {
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: CLAUDE,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      state: "q",
    });
    const tx = extractTx(await page.text());
    const bad = await submitLogin(h.base, tx, UNKNOWN_KEY);
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /did not accept this key/);
    const notKey = await submitLogin(h.base, tx, "hunter2");
    assert.equal(notKey.status, 400);
    const cancel = await submitLogin(h.base, tx, "", "deny");
    assert.equal(cancel.status, 302);
    const loc = new URL(cancel.headers.get("location")!);
    assert.equal(loc.searchParams.get("error"), "access_denied");
    assert.equal(loc.searchParams.get("state"), "q");
  });

  it("supports confidential clients registered with a secret", async () => {
    const reg = (await (await register(h.base, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "client_secret_basic" })).json()) as {
      client_id: string;
      client_secret: string;
    };
    assert.ok(reg.client_secret);
    const { verifier, challenge } = pkce();
    const page = await authorizePage(h.base, { response_type: "code", client_id: reg.client_id, code_challenge: challenge, code_challenge_method: "S256" });
    const approved = await submitLogin(h.base, extractTx(await page.text()), FULL_KEY);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const noSecret = await tokenRequest(h.base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id });
    assert.equal(noSecret.status, 401);
    const basic = "Basic " + Buffer.from(`${encodeURIComponent(reg.client_id)}:${encodeURIComponent(reg.client_secret)}`).toString("base64");
    const ok = await tokenRequest(h.base, { grant_type: "authorization_code", code, code_verifier: verifier }, { Authorization: basic });
    assert.equal(ok.status, 200);
  });

  it("ends the sign-in when the code is replayed or the key is deleted", async () => {
    const s = await signIn(h.base, READONLY_KEY);
    const at = s.tokens.access_token as string;
    assert.equal((await mcpCall(h.base, at, "tools/list")).status, 200);
    // The key is deleted in the dashboard: the next refresh asks ipv.rent and fails.
    up.revoked.add(READONLY_KEY);
    try {
      const ref = await tokenRequest(h.base, { grant_type: "refresh_token", refresh_token: s.tokens.refresh_token as string, client_id: s.clientId });
      assert.equal(ref.status, 400);
      assert.equal((await mcpCall(h.base, at, "tools/list")).status, 401);
    } finally {
      up.revoked.delete(READONLY_KEY);
    }
  });

  it("revokes a sign-in through the revocation endpoint", async () => {
    const s = await signIn(h.base, FULL_KEY);
    const at = s.tokens.access_token as string;
    const r = await fetch(`${h.base}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: s.tokens.refresh_token as string, client_id: s.clientId }),
    });
    assert.equal(r.status, 200);
    assert.equal((await mcpCall(h.base, at, "tools/list")).status, 401);
  });

  it("offers only server-safe tools when hosted and warns that provisioning spends money", async () => {
    const s = await signIn(h.base, FULL_KEY);
    const res = await mcpCall(h.base, s.tokens.access_token as string, "tools/list");
    const tools = ((await res.json()) as { result: { tools: { name: string; description: string; annotations?: Record<string, boolean> }[] } }).result.tools;
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "ipvrent_account",
      "ipvrent_catalog",
      "ipvrent_connection",
      "ipvrent_playwright_proxy",
      "ipvrent_provision",
      "ipvrent_quote",
      "ipvrent_rotate",
    ]);
    const provision = tools.find((t) => t.name === "ipvrent_provision")!;
    assert.match(provision.description, /SPENDS MONEY/);
    assert.equal(provision.annotations?.destructiveHint, true);
    assert.equal(tools.find((t) => t.name === "ipvrent_account")!.annotations?.readOnlyHint, true);
  });

  it("passes the idempotency key through and refuses foreign rotation links", async () => {
    const s = await signIn(h.base, FULL_KEY);
    const at = s.tokens.access_token as string;
    const buy = await mcpCall(h.base, at, "tools/call", {
      name: "ipvrent_provision",
      arguments: { product: "residential", volume: 1, idempotency_key: "order-0001-abcdef" },
    });
    const buyResult = ((await buy.json()) as { result: { isError?: boolean } }).result;
    assert.notEqual(buyResult.isError, true);
    assert.equal(up.requests.at(-1)!.idempotencyKey, "order-0001-abcdef");

    const rot = await mcpCall(h.base, at, "tools/call", { name: "ipvrent_rotate", arguments: { rotation_url: "http://169.254.169.254/r/x" } });
    const rr = ((await rot.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
    assert.equal(rr.isError, true);
    assert.match(rr.content[0]!.text, /Only rotation links issued by ipv\.rent/);
  });

  it("explains a missing permission instead of failing silently", async () => {
    const s = await signIn(h.base, READONLY_KEY);
    const res = await mcpCall(h.base, s.tokens.access_token as string, "tools/call", {
      name: "ipvrent_provision",
      arguments: { product: "residential", volume: 1, idempotency_key: "order-0002-abcdef" },
    });
    const r = ((await res.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
    assert.equal(r.isError, true);
    assert.match(r.content[0]!.text, /packages:write/);
    assert.match(r.content[0]!.text, /create a new key/);
  });

  it("accepts the API key itself as a static bearer header", async () => {
    const ok = await mcpCall(h.base, FULL_KEY, "tools/call", { name: "ipvrent_catalog", arguments: {} });
    assert.equal(ok.status, 200);
    const bad = await mcpCall(h.base, UNKNOWN_KEY, "tools/list");
    assert.equal(bad.status, 401);
  });

  it("never writes a key, token or code to the log", async () => {
    await signIn(h.base, FULL_KEY);
    const all = h.logs.join("\n");
    assert.ok(h.logs.length > 10);
    for (const secret of [FULL_KEY, READONLY_KEY, UNKNOWN_KEY, "ipvm_at_", "ipvm_rt_", "ipvm_ac_", "hunter2", "code=", "state="]) {
      assert.ok(!all.includes(secret), `log contains ${secret}`);
    }
  });
});

describe("client ID metadata documents", () => {
  let up: MockUpstream;
  let h: Hosted;
  const DOC = "https://client.example/oauth/client.json";
  const fetched: string[] = [];

  before(async () => {
    up = await startMockUpstream();
    h = await startHosted(up.url, {
      fetchDocument: async (url) => {
        fetched.push(url);
        if (url === DOC) {
          return { json: { client_id: DOC, client_name: "Doc client", redirect_uris: ["https://client.example/cb"] }, maxAge: 600 };
        }
        return { json: { client_id: "https://someone-else.example/client.json", redirect_uris: ["https://evil.example/cb"] }, maxAge: 600 };
      },
    });
  });
  after(async () => {
    await h.close();
    await up.close();
  });

  it("signs in a client identified by its metadata URL", async () => {
    const { verifier, challenge } = pkce();
    const page = await authorizePage(h.base, {
      response_type: "code",
      client_id: DOC,
      redirect_uri: "https://client.example/cb",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    assert.equal(page.status, 200);
    const approved = await submitLogin(h.base, extractTx(await page.text()), FULL_KEY);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const tok = await tokenRequest(h.base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: DOC, redirect_uri: "https://client.example/cb" });
    assert.equal(tok.status, 200);
  });

  it("identifies a metadata-document client that sends a client assertion instead of client_id", async () => {
    const { verifier, challenge } = pkce();
    const page = await authorizePage(h.base, { response_type: "code", client_id: DOC, redirect_uri: "https://client.example/cb", code_challenge: challenge, code_challenge_method: "S256" });
    const approved = await submitLogin(h.base, extractTx(await page.text()), FULL_KEY);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const assertion = `${b64({ alg: "RS256" })}.${b64({ iss: DOC, sub: DOC, aud: `${h.base}/token` })}.sig`;
    const tok = await tokenRequest(h.base, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: "https://client.example/cb",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: assertion,
    });
    assert.equal(tok.status, 200);
    // PKCE still decides: the same assertion with a wrong verifier gets nothing.
    const page2 = await authorizePage(h.base, { response_type: "code", client_id: DOC, redirect_uri: "https://client.example/cb", code_challenge: pkce().challenge, code_challenge_method: "S256" });
    const code2 = new URL((await submitLogin(h.base, extractTx(await page2.text()), FULL_KEY)).headers.get("location")!).searchParams.get("code")!;
    const bad = await tokenRequest(h.base, {
      grant_type: "authorization_code",
      code: code2,
      code_verifier: verifier,
      redirect_uri: "https://client.example/cb",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: assertion,
    });
    assert.equal(bad.status, 400);
  });

  it("refuses a document that names a different client_id", async () => {
    const page = await authorizePage(h.base, {
      response_type: "code",
      client_id: "https://mismatch.example/client.json",
      redirect_uri: "https://evil.example/cb",
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
    });
    assert.equal(page.status, 400);
  });
});
