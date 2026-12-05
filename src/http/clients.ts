import type { Keyring } from "./crypto.js";
import { randomId, safeEqual } from "./crypto.js";
import { safeGetJson, SafeFetchError } from "./safe-fetch.js";
import { RateLimiter } from "./state.js";

export type AuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface ClientInfo {
  client_id: string;
  redirect_uris: string[];
  client_name?: string;
  token_endpoint_auth_method: AuthMethod;
  kind: "registered" | "metadata_document";
  /** For a metadata-document client: the host that published the document, the one thing about it that is verified. */
  host?: string;
}

export class ClientError extends Error {
  constructor(
    public readonly error: string,
    message: string,
  ) {
    super(message);
  }
}

const DCR_PREFIX = "ipvc_";
const SECRET_PREFIX = "ipvs_";
const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;
const MAX_NAME_LENGTH = 100;

// Schemes a browser must never be sent to with a code, whatever a client registers.
const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "about:", "blob:", "filesystem:", "ftp:", "ws:", "wss:"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

interface DcrPayload {
  u: string[];
  n?: string;
  m: AuthMethod;
  t: number;
  // Random: without it two registrations with the same metadata in the same second got the same
  // client_id, and so the same client_secret - shared credentials between strangers.
  r: string;
}

export interface DocumentLimits {
  /** Metadata documents fetched per minute on behalf of one caller address. */
  perIp: number;
  /** Metadata documents fetched per minute in total. */
  total: number;
  /** Looked-up documents (and failures) remembered at once. */
  cacheSize: number;
}

const DEFAULT_DOCUMENT_LIMITS: DocumentLimits = { perIp: 10, total: 120, cacheSize: 1000 };

// Clients are not stored. A dynamically registered client's id IS its registration (redirect URIs,
// name, auth method) signed with a key of its own (MCP_CLIENT_ID_SECRET), and its secret, when it has
// one, is a MAC of that id. A metadata-document client's id is the https URL of its document, fetched
// on demand and cached.
export class ClientRegistry {
  // Insertion order is recency: a hit is moved to the end, the first entry is the one to drop.
  private readonly cache = new Map<string, { info: ClientInfo | null; until: number }>();
  private readonly limits: DocumentLimits;
  private readonly fetchesPerIp: RateLimiter;
  private readonly fetchesTotal: RateLimiter;

  constructor(
    private readonly keys: Keyring,
    private readonly fetchDocument: typeof safeGetJson = safeGetJson,
    limits: Partial<DocumentLimits> = {},
  ) {
    this.limits = { ...DEFAULT_DOCUMENT_LIMITS, ...limits };
    this.fetchesPerIp = new RateLimiter(this.limits.perIp, 60_000);
    this.fetchesTotal = new RateLimiter(this.limits.total, 60_000);
  }

  register(body: unknown, nowSec = Math.floor(Date.now() / 1000)): Record<string, unknown> {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ClientError("invalid_client_metadata", "The registration body must be a JSON object.");
    }
    const m = body as Record<string, unknown>;
    const uris = m.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
      throw new ClientError("invalid_redirect_uri", `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs.`);
    }
    for (const u of uris) checkRedirectUri(u);

    const method = (m.token_endpoint_auth_method ?? "client_secret_basic") as AuthMethod;
    if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
      throw new ClientError("invalid_client_metadata", "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.");
    }
    const grants = (m.grant_types ?? ["authorization_code"]) as unknown;
    if (!Array.isArray(grants) || grants.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
      throw new ClientError("invalid_client_metadata", "Only the authorization_code and refresh_token grants are supported.");
    }
    const responses = (m.response_types ?? ["code"]) as unknown;
    if (!Array.isArray(responses) || responses.some((r) => r !== "code")) {
      throw new ClientError("invalid_client_metadata", "Only the code response type is supported.");
    }
    const name = cleanName(m.client_name);

    const payload: DcrPayload = { u: uris as string[], m: method, t: nowSec, r: randomId(12) };
    if (name) payload.n = name;
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const clientId = `${DCR_PREFIX}${encoded}.${this.keys.mac("client-id", encoded)}`;

    const out: Record<string, unknown> = {
      client_id: clientId,
      client_id_issued_at: nowSec,
      redirect_uris: uris,
      token_endpoint_auth_method: method,
      grant_types: grants,
      response_types: ["code"],
    };
    if (name) out.client_name = name;
    if (method !== "none") {
      out.client_secret = this.secretFor(clientId);
      out.client_secret_expires_at = 0;
    }
    return out;
  }

  /** `ip` is the caller's address: a metadata-document lookup is a request from our server, paid per caller. */
  async resolve(clientId: string, ip: string): Promise<ClientInfo | null> {
    if (clientId.startsWith(DCR_PREFIX)) return this.resolveRegistered(clientId);
    if (clientId.startsWith("https://")) return this.resolveDocument(clientId, ip);
    return null;
  }

  authenticate(client: ClientInfo, secret: string | undefined): boolean {
    if (client.token_endpoint_auth_method === "none") return true;
    return secret !== undefined && safeEqual(secret, this.secretFor(client.client_id));
  }

  private secretFor(clientId: string): string {
    return SECRET_PREFIX + this.keys.mac("client-secret", clientId);
  }

  private resolveRegistered(clientId: string): ClientInfo | null {
    const body = clientId.slice(DCR_PREFIX.length);
    const dot = body.lastIndexOf(".");
    if (dot <= 0) return null;
    const encoded = body.slice(0, dot);
    if (!this.keys.verifyMac("client-id", encoded, body.slice(dot + 1))) return null;
    try {
      const p = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as DcrPayload;
      return {
        client_id: clientId,
        redirect_uris: p.u,
        client_name: cleanName(p.n),
        token_endpoint_auth_method: p.m,
        kind: "registered",
      };
    } catch {
      return null;
    }
  }

  // Client ID Metadata Document: the client_id is the URL of a JSON document the client publishes.
  private async resolveDocument(clientId: string, ip: string, now = Date.now()): Promise<ClientInfo | null> {
    const hit = this.cache.get(clientId);
    if (hit && hit.until > now) {
      this.cache.delete(clientId);
      this.cache.set(clientId, hit);
      return hit.info;
    }
    // Every miss is an outgoing request to an address a stranger chose, triggered by an anonymous
    // GET. Bounded per caller and in total; a refused lookup is not cached, so the real client gets
    // through once the minute is over.
    if (!this.fetchesPerIp.hit(ip, now).ok || !this.fetchesTotal.hit("", now).ok) return null;
    let info: ClientInfo | null = null;
    let ttl = 60;
    try {
      const url = new URL(clientId);
      if (url.pathname === "/" || url.hash || clientId.length > MAX_URI_LENGTH) throw new SafeFetchError("not a document URL");
      const { json, maxAge } = await this.fetchDocument(clientId, { maxBytes: 10_000, timeoutMs: 5_000 });
      info = parseDocument(clientId, json);
      ttl = Math.min(Math.max(maxAge ?? 600, 60), 86_400);
    } catch {
      info = null;
      ttl = 30;
    }
    this.cache.delete(clientId);
    while (this.cache.size >= this.limits.cacheSize) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
    this.cache.set(clientId, { info, until: now + ttl * 1000 });
    return info;
  }
}

function parseDocument(clientId: string, json: unknown): ClientInfo {
  if (!json || typeof json !== "object") throw new ClientError("invalid_client", "metadata document is not an object");
  const d = json as Record<string, unknown>;
  // The document must name itself: otherwise any URL serving someone else's metadata would do.
  if (d.client_id !== clientId) throw new ClientError("invalid_client", "client_id in the document does not match its URL");
  const uris = d.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
    throw new ClientError("invalid_client", "redirect_uris missing");
  }
  for (const u of uris) checkRedirectUri(u);
  // A metadata-document client holds no secret of ours; it is treated as public and held to PKCE.
  return {
    client_id: clientId,
    redirect_uris: uris as string[],
    client_name: cleanName(d.client_name),
    token_endpoint_auth_method: "none",
    kind: "metadata_document",
    host: new URL(clientId).hostname,
  };
}

// A client's name is whatever the client says it is. It is shown on the sign-in page, so control
// characters, bidirectional overrides and invisible characters - which can make one name read as
// another - are removed before it is stored or shown.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]/gu;

export function cleanName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = raw.normalize("NFC").replace(UNSAFE_CHARS, "").replace(/\s+/gu, " ").trim();
  return name ? [...name].slice(0, MAX_NAME_LENGTH).join("") : undefined;
}

// https anywhere; http only to this machine (native apps, RFC 8252); a private app scheme (cursor://,
// vscode://) for desktop apps. Never a scheme that would run or read something in the browser.
export function checkRedirectUri(raw: unknown): void {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URI_LENGTH) {
    throw new ClientError("invalid_redirect_uri", "Each redirect URI must be a non-empty string.");
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ClientError("invalid_redirect_uri", `Not a valid URI: ${raw.slice(0, 100)}`);
  }
  if (u.hash) throw new ClientError("invalid_redirect_uri", "A redirect URI must not contain a fragment.");
  if (FORBIDDEN_SCHEMES.has(u.protocol)) throw new ClientError("invalid_redirect_uri", `The ${u.protocol} scheme is not allowed.`);
  if (u.protocol === "http:" && !LOOPBACK.has(u.hostname)) {
    throw new ClientError("invalid_redirect_uri", "http redirect URIs are allowed only for localhost.");
  }
  if (u.username || u.password) throw new ClientError("invalid_redirect_uri", "A redirect URI must not contain credentials.");
}

// Exact match, except that a loopback redirect may use any port (RFC 8252 7.3): native apps such as
// Claude Code pick a free port per sign-in.
export function redirectMatches(requested: string, registered: string): boolean {
  if (requested === registered) return true;
  let a: URL;
  let b: URL;
  try {
    a = new URL(requested);
    b = new URL(registered);
  } catch {
    return false;
  }
  if (a.protocol !== "http:" || b.protocol !== "http:") return false;
  if (!LOOPBACK.has(a.hostname) || a.hostname !== b.hostname) return false;
  return a.pathname === b.pathname && a.search === b.search;
}
