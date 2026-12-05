import fs from "node:fs";
import path from "node:path";

// One sign-in ("family") as the server remembers it. Tokens themselves are sealed blobs the client
// holds; this record is what lets the server refuse a token that is still well-formed: a revoked
// sign-in, or a refresh token that was already exchanged.
export interface FamilyRecord {
  /** Generation of the one refresh token of this sign-in that may still be exchanged. */
  n: number;
  /** Expiry in seconds: that of the newest refresh token. Refreshing pushes it forward. */
  e: number;
  /** When the family last rotated, ms. */
  t: number;
  /** Revoked: every token of the sign-in is refused until the record expires. */
  r?: 1;
}

const GRANTS = "grants.jsonl";
const KEYS = "keys.jsonl";

// Families are kept in memory and, with a state directory, appended to a JSON-lines file that is
// replayed on start, so revocations and spent refresh tokens survive a restart or a redeploy. The
// file is rewritten from memory once most of its lines are outdated.
//
// A second file lists, per secret, the SHA-256 of every API key the server sealed into a token: if a
// secret leaks, those are the keys to revoke. The digest is what ipv.rent itself
// stores for a key, and it cannot be turned back into the key.
export class GrantStore {
  private readonly families = new Map<string, FamilyRecord>();
  private readonly keysSeen = new Set<string>();
  private grantsFd: number | null = null;
  private keysFd: number | null = null;
  private lines = 0;

  private constructor(
    private readonly dir: string | null,
    private readonly now: () => number,
  ) {}

  static open(dir: string | null, now: () => number = Date.now): GrantStore {
    const store = new GrantStore(dir, now);
    if (dir) store.load(dir);
    return store;
  }

  get persistent(): boolean {
    return this.dir !== null;
  }

  get size(): number {
    return this.families.size;
  }

  /** The live record of a family, or null when it is unknown or expired. */
  get(family: string): FamilyRecord | null {
    const r = this.families.get(family);
    return r && r.e >= this.nowSec() ? r : null;
  }

  create(family: string, expSec: number): void {
    this.put(family, { n: 0, e: expSec, t: this.now() });
  }

  rotate(family: string, generation: number, expSec: number): void {
    const r = this.families.get(family);
    if (!r) return;
    // On disk before the client gets the new pair: a host crash must not make the spent token valid again.
    this.put(family, { ...r, n: generation, e: Math.max(r.e, expSec), t: this.now() }, true);
  }

  revoke(family: string): void {
    const r = this.families.get(family);
    if (!r || r.r) return;
    // A revocation must not be lost to a crash right after the client was told it happened.
    this.put(family, { ...r, r: 1 }, true);
  }

  recordKey(secretFingerprint: string, keyDigest: string): void {
    const id = `${secretFingerprint}:${keyDigest}`;
    if (this.keysSeen.has(id)) return;
    this.keysSeen.add(id);
    if (this.keysFd !== null) {
      fs.writeSync(this.keysFd, JSON.stringify({ s: secretFingerprint, d: keyDigest, at: new Date(this.now()).toISOString() }) + "\n");
    }
  }

  sweep(): void {
    const sec = this.nowSec();
    for (const [f, r] of this.families) if (r.e < sec) this.families.delete(f);
    if (this.grantsFd !== null && this.lines > this.families.size * 2 + 1000) this.compact();
  }

  close(): void {
    for (const fd of [this.grantsFd, this.keysFd]) if (fd !== null) fs.closeSync(fd);
    this.grantsFd = this.keysFd = null;
  }

  private put(family: string, r: FamilyRecord, durable = false): void {
    this.families.set(family, r);
    if (this.grantsFd === null) return;
    fs.writeSync(this.grantsFd, JSON.stringify({ f: family, ...r }) + "\n");
    this.lines++;
    if (durable) fs.fdatasyncSync(this.grantsFd);
  }

  private load(dir: string): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sec = this.nowSec();
    for (const line of readLines(path.join(dir, GRANTS))) {
      const v = parse(line) as ({ f?: unknown } & Partial<FamilyRecord>) | null;
      if (!v || typeof v.f !== "string" || typeof v.n !== "number" || typeof v.e !== "number") continue;
      this.lines++;
      // Last line wins: every line is the whole record at that moment.
      if (v.e < sec) this.families.delete(v.f);
      else this.families.set(v.f, { n: v.n, e: v.e, t: typeof v.t === "number" ? v.t : 0, ...(v.r ? { r: 1 as const } : {}) });
    }
    for (const line of readLines(path.join(dir, KEYS))) {
      const v = parse(line) as { s?: unknown; d?: unknown } | null;
      if (v && typeof v.s === "string" && typeof v.d === "string") this.keysSeen.add(`${v.s}:${v.d}`);
    }
    this.grantsFd = fs.openSync(path.join(dir, GRANTS), "a", 0o600);
    this.keysFd = fs.openSync(path.join(dir, KEYS), "a", 0o600);
    if (this.lines > this.families.size * 2 + 1000) this.compact();
  }

  private compact(): void {
    const file = path.join(this.dir!, GRANTS);
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    for (const [f, r] of this.families) fs.writeSync(fd, JSON.stringify({ f, ...r }) + "\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp, file);
    if (this.grantsFd !== null) fs.closeSync(this.grantsFd);
    this.grantsFd = fs.openSync(file, "a", 0o600);
    this.lines = this.families.size;
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000);
  }
}

/**
 * Digests of the API keys recorded in a state directory, per secret fingerprint. Reads only: it is
 * run next to a live server, by the affected-keys command after a secret leaks.
 */
export function readKeyDigests(dir: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const line of readLines(path.join(dir, KEYS))) {
    const v = parse(line) as { s?: unknown; d?: unknown } | null;
    if (!v || typeof v.s !== "string" || typeof v.d !== "string") continue;
    if (!out.has(v.s)) out.set(v.s, new Set());
    out.get(v.s)!.add(v.d);
  }
  return out;
}

function readLines(file: string): string[] {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

function parse(line: string): unknown {
  // A crash can leave half a line at the end of the file; it is skipped.
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// An authorization code is a random reference to this record, kept in memory for its two minutes of
// life: the URL that carries the code to the client carries nothing else.
export interface PendingCode {
  k: string; // API key
  c: string; // hash of the client_id
  r: string; // resource
  f: string; // family the tokens will belong to
  u: string; // redirect_uri
  x: string; // code_challenge
  e: number; // expiry, seconds
  ru?: true; // redirect_uri was in the authorization request
  used?: true;
}

export class CodeStore {
  private readonly codes = new Map<string, PendingCode>();

  constructor(private readonly cap = 100_000) {}

  /** False when too many sign-ins are pending at once. */
  put(code: string, value: PendingCode, nowSec: number): boolean {
    if (this.codes.size >= this.cap) this.sweep(nowSec);
    if (this.codes.size >= this.cap) return false;
    this.codes.set(code, value);
    return true;
  }

  get(code: string, nowSec: number): PendingCode | null {
    const c = this.codes.get(code);
    return c && c.e >= nowSec ? c : null;
  }

  sweep(nowSec: number): void {
    for (const [k, v] of this.codes) if (v.e < nowSec) this.codes.delete(k);
  }
}

// Fixed-window counter per key. It stops one caller from hammering an endpoint; it is not a fairness
// mechanism.
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; reset: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  hit(key: string, now = Date.now()): { ok: boolean; retryAfter: number } {
    let h = this.hits.get(key);
    if (!h || h.reset <= now) {
      if (this.hits.size > 100_000) this.sweep(now);
      h = { count: 0, reset: now + this.windowMs };
      this.hits.set(key, h);
    }
    h.count++;
    return { ok: h.count <= this.limit, retryAfter: Math.max(1, Math.ceil((h.reset - now) / 1000)) };
  }

  /** Whether the key is over its limit, without counting this look. */
  blocked(key: string, now = Date.now()): boolean {
    const h = this.hits.get(key);
    return h !== undefined && h.reset > now && h.count >= this.limit;
  }

  private sweep(now: number): void {
    for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
  }
}
