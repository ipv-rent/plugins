import { sha256b64 } from "./crypto.js";
import { VERSION } from "../version.js";

export type KeyStatus = "valid" | "invalid" | "unavailable";

// Asks ipv.rent whether an API key is alive. Any answer past authentication proves the key: a 403
// (the key lacks catalog:read) and a 429 (its budget is spent) are only ever given to an authenticated
// key - the engine charges the per-key budget and checks scopes after the key has been accepted.
//
// Only the engine's own answers count, and the engine answers every API request with JSON. An edge in
// front of it (a firewall block page, a challenge, a rate limit) answers with HTML and says nothing
// about the key: that is "unavailable", never "valid" and never "invalid".
//
// Results are cached by a hash of the key, never the key itself, so a client sending a static key on
// every request costs ipv.rent one check per few minutes rather than one per request.
export class KeyChecker {
  private readonly cache = new Map<string, { status: KeyStatus; until: number }>();

  constructor(
    private readonly apiBase: string,
    private readonly validTtlMs = 5 * 60_000,
    private readonly invalidTtlMs = 60_000,
  ) {}

  async check(apiKey: string, { fresh = false } = {}): Promise<KeyStatus> {
    const id = sha256b64(apiKey);
    const now = Date.now();
    const hit = this.cache.get(id);
    if (!fresh && hit && hit.until > now) return hit.status;

    let status: KeyStatus;
    try {
      const res = await fetch(`${this.apiBase}/products`, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": `ipvrent-mcp/${VERSION} (hosted)`,
        },
        signal: AbortSignal.timeout(10_000),
      });
      await res.arrayBuffer().catch(() => undefined);
      const fromApi = /\bjson\b/i.test(res.headers.get("content-type") ?? "") && !res.headers.has("cf-mitigated");
      if (!fromApi) status = "unavailable";
      else if (res.ok || res.status === 403 || res.status === 429) status = "valid";
      else if (res.status === 401) status = "invalid";
      else status = "unavailable";
    } catch {
      status = "unavailable";
    }
    if (status !== "unavailable") {
      if (this.cache.size > 10_000) this.cache.clear();
      this.cache.set(id, { status, until: now + (status === "valid" ? this.validTtlMs : this.invalidTtlMs) });
    }
    return status;
  }
}

// What an ipv.rent API key looks like. Checked before calling ipv.rent so a pasted password or a typo
// never leaves our server.
export function looksLikeApiKey(value: string): boolean {
  return /^ipvr_[A-Za-z0-9_\-]{16,200}$/.test(value);
}
