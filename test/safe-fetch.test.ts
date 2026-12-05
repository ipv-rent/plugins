import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPublicAddress, safeGetJson, SafeFetchError } from "../src/http/safe-fetch.js";
import { checkRedirectUri, redirectMatches } from "../src/http/clients.js";
import { canonicalResource } from "../src/http/oauth.js";
import { checkRotationUrl } from "../src/tools.js";

describe("SSRF guard for metadata documents", () => {
  it("classifies addresses", () => {
    for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPublicAddress(a), true, a);
    for (const a of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fe80::1",
      "fd00::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::a9fe:a9fe",
      "2002:7f00:1::",
      // IPv4-compatible (::/96), in both spellings, whatever address it carries.
      "::7f00:1",
      "::127.0.0.1",
      "::a9fe:a9fe",
      "::8.8.8.8",
      "not-an-ip",
    ]) {
      assert.equal(isPublicAddress(a), false, a);
    }
  });

  it("refuses non-https, odd ports, credentials, private literals and localhost", async () => {
    const opts = { maxBytes: 1000, timeoutMs: 2000 };
    for (const url of [
      "http://example.com/client.json",
      "https://example.com:8443/client.json",
      "https://user:pass@example.com/client.json",
      "https://127.0.0.1/client.json",
      "https://[::1]/client.json",
      "https://169.254.169.254/latest/meta-data",
    ]) {
      await assert.rejects(safeGetJson(url, opts), SafeFetchError, url);
    }
  });

  it("refuses a name that resolves to a private address where the socket is opened", async () => {
    // Nothing listens on 443 here either, so only this message proves the lookup hook refused it:
    // a closed port would be "fetch failed".
    await assert.rejects(
      safeGetJson("https://localhost/client.json", { maxBytes: 1000, timeoutMs: 2000 }),
      (e: unknown) => e instanceof SafeFetchError && e.message === "non-public address",
    );
  });
});

describe("redirect URI and resource rules", () => {
  it("accepts https, loopback http and app schemes; refuses the rest", () => {
    for (const ok of ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:6274/oauth/callback", "http://localhost/callback", "cursor://anysphere.cursor-mcp/oauth/callback"]) {
      assert.doesNotThrow(() => checkRedirectUri(ok), ok);
    }
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "http://example.com/cb", "file:///etc/passwd", "https://a.example/cb#x", "https://u:p@a.example/cb", 42]) {
      assert.throws(() => checkRedirectUri(bad), String(bad));
    }
  });

  it("matches loopback redirects on any port but nothing else loosely", () => {
    assert.ok(redirectMatches("http://localhost:5555/callback", "http://localhost/callback"));
    assert.ok(redirectMatches("http://127.0.0.1:1/callback", "http://127.0.0.1:2/callback"));
    assert.ok(!redirectMatches("http://127.0.0.1:1/callback", "http://localhost/callback"));
    assert.ok(!redirectMatches("http://localhost:1/other", "http://localhost/callback"));
    assert.ok(!redirectMatches("https://claude.ai/api/mcp/auth_callback/", "https://claude.ai/api/mcp/auth_callback"));
  });

  it("compares resources in canonical form", () => {
    assert.equal(canonicalResource("HTTPS://MCP.ipv.rent:443/mcp/"), "https://mcp.ipv.rent/mcp");
    assert.equal(canonicalResource("https://mcp.ipv.rent/mcp#x"), null);
    assert.equal(canonicalResource("https://mcp.ipv.rent/mcp?a=1"), null);
  });

  it("lets ipvrent_rotate call only our rotation links", () => {
    const origins = ["https://ipv.rent"];
    assert.doesNotThrow(() => checkRotationUrl("https://ipv.rent/r/abc123", origins));
    for (const bad of ["https://evil.example/r/abc", "https://ipv.rent/api/v1/balance", "http://ipv.rent/r/abc", "https://ipv.rent/r/a/b", "https://u:p@ipv.rent/r/a"]) {
      assert.throws(() => checkRotationUrl(bad, origins), bad);
    }
  });
});
