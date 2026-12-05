import type { IncomingMessage, ServerResponse } from "node:http";
import type { HostedConfig } from "./config.js";
import { ClientError, ClientRegistry, redirectMatches, type ClientInfo } from "./clients.js";
import { Keyring, randomId, sha256b64, sha256hex } from "./crypto.js";
import { KeyChecker, looksLikeApiKey } from "./keycheck.js";
import type { Logger } from "./log.js";
import { format, MESSAGES, pickLang, sentences, type Lang } from "./i18n.js";
import { describeRedirect, errorPage, loginPage, pageHeaders } from "./pages.js";
import { CodeStore, GrantStore, RateLimiter } from "./state.js";
import { basicAuth, CORS_HEADERS, HttpError, readBody, readParams, redirect, sendHtml, sendJson } from "./util.js";

export const SCOPE = "ipvrent";

const AT = "ipvm_at_";
const RT = "ipvm_rt_";
const AC = "ipvm_ac_";

// What every token carries. `k` is the user's ipv.rent API key: it only ever exists sealed inside a
// token the client holds, and is opened per request to call ipv.rent on the user's behalf.
interface Grant {
  k: string; // API key
  c: string; // hash of the client_id the grant was issued to
  r: string; // resource (audience)
  s: string; // scope
  f: string; // family: every token descended from one sign-in
}
type AccessClaims = Grant & { e: number };
type RefreshClaims = Grant & { e: number; n: number }; // n: generation within the family
interface LoginTx {
  c: string; // client_id
  u: string; // redirect_uri
  x: string; // code_challenge
  st?: string; // state
  r: string; // resource
  e: number;
  ru?: 1; // redirect_uri was in the request, so /token must repeat it
}

interface TokenResult {
  status: number;
  body: Record<string, unknown>;
}

// Refresh tokens rotate on every use. A repeat of the same token within this window is a client
// race (two requests in flight, or a lost response): it gets the very answer the first one got.
// Past the window a repeat is treated as theft and ends the whole sign-in.
const REUSE_GRACE_MS = 30_000;

export interface OAuthOptions {
  now?: () => number;
  /** Refreshes per sign-in per 10 minutes. */
  refreshesPerFamily?: number;
  /** Failed registrations per address per hour. */
  registerFailures?: number;
}

export class OAuthServer {
  private readonly resourceId: string;
  private readonly acceptedResources: Set<string>;
  private readonly loginLimiter: RateLimiter;
  private readonly refreshLimiter: RateLimiter;
  private readonly registerFailLimiter: RateLimiter;
  private readonly now: () => number;
  private readonly inflight = new Map<string, Promise<TokenResult>>();
  private readonly recent = new Map<string, { result: TokenResult; until: number }>();

  constructor(
    private readonly cfg: HostedConfig,
    private readonly keys: Keyring,
    private readonly clients: ClientRegistry,
    private readonly store: GrantStore,
    private readonly codes: CodeStore,
    private readonly keyChecker: KeyChecker,
    private readonly log: Logger,
    opts: OAuthOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.loginLimiter = new RateLimiter(cfg.loginAttempts, 10 * 60_000);
    this.refreshLimiter = new RateLimiter(opts.refreshesPerFamily ?? 30, 10 * 60_000);
    this.registerFailLimiter = new RateLimiter(opts.registerFailures ?? 30, 60 * 60_000);
    this.resourceId = canonicalResource(cfg.resource)!;
    this.acceptedResources = new Set([this.resourceId, canonicalResource(cfg.publicUrl)!]);
  }

  get resourceMetadataUrl(): string {
    return `${this.cfg.publicUrl}/.well-known/oauth-protected-resource/mcp`;
  }

  // RFC 9728
  protectedResourceMetadata(): Record<string, unknown> {
    return {
      resource: this.cfg.resource,
      authorization_servers: [this.cfg.publicUrl],
      bearer_methods_supported: ["header"],
      scopes_supported: [SCOPE],
      resource_name: "ipv.rent",
      resource_documentation: this.cfg.docsUrl,
    };
  }

  // RFC 8414. CIMD support is advertised together with "none": that pair is what makes clients that
  // publish a metadata document use it instead of registering.
  authorizationServerMetadata(): Record<string, unknown> {
    const base = this.cfg.publicUrl;
    return {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      revocation_endpoint: `${base}/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [SCOPE],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      service_documentation: this.cfg.docsUrl,
    };
  }

  // ---------------- registration (RFC 7591) ----------------

  // Registration is stateless and cheap, and platforms register from a few shared addresses, so only
  // failed attempts count against an address.
  async register(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    if (this.registerFailLimiter.blocked(ip)) {
      return sendJson(res, 429, { error: "too_many_requests" }, CORS_HEADERS);
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req, 16_384)).toString("utf8"));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      this.registerFailLimiter.hit(ip);
      return sendJson(res, 400, { error: "invalid_client_metadata", error_description: "Body must be JSON." }, CORS_HEADERS);
    }
    try {
      const out = this.clients.register(body, this.nowSec());
      this.log.info("client.registered", { auth_method: String(out.token_endpoint_auth_method) });
      sendJson(res, 201, out, CORS_HEADERS);
    } catch (e) {
      if (e instanceof ClientError) {
        this.registerFailLimiter.hit(ip);
        return sendJson(res, 400, { error: e.error, error_description: e.message }, CORS_HEADERS);
      }
      throw e;
    }
  }

  // ---------------- authorization endpoint ----------------

  // Every problem with the request is shown on a page, never sent back to the redirect URI: anyone can
  // register a client, so an error redirect issued before the user acted would turn this domain into
  // a trampoline to any address (RFC 9700 4.11.2). The only redirects are the user's own Connect and
  // Cancel.
  async authorizeGet(res: ServerResponse, params: URLSearchParams, ip: string, lang: Lang = "en"): Promise<void> {
    const t = MESSAGES[lang];
    const fail = (message: string) => sendHtml(res, 400, errorPage(lang, t.cannotConnect, message), pageHeaders(lang));
    // What is wrong with the request is named in the protocol's own terms and stays in English: it is
    // for whoever builds the app. The sentence around it tells the reader what to do.
    const bad = (detail: string) => fail(sentences(lang, format(t.badRequest, { detail }), t.startAgain));

    const pre = await this.resolveClientAndRedirect(params.get("client_id"), params.get("redirect_uri"), ip);
    if ("unknown" in pre) return fail(t.unknownClient);
    if ("detail" in pre) return bad(pre.detail);
    const { client, redirectUri } = pre;
    const state = params.get("state") ?? undefined;

    if (state !== undefined && state.length > 2048) return bad("state is longer than 2048 characters");
    if (params.get("response_type") !== "code") return bad("response_type is not code");
    const challenge = params.get("code_challenge");
    if (!challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return bad("no valid PKCE code_challenge");
    if (params.get("code_challenge_method") !== "S256") return bad("code_challenge_method is not S256");
    if (params.getAll("resource").length > 1) return bad("more than one resource");
    const resource = params.get("resource");
    if (resource !== null && !this.acceptsResource(resource)) return bad("resource is a different server");

    const tx: LoginTx = {
      c: client.client_id,
      u: redirectUri,
      x: challenge,
      r: this.resourceId,
      e: this.nowSec() + this.cfg.loginTtl,
    };
    if (state !== undefined) tx.st = state;
    if (params.get("redirect_uri") !== null) tx.ru = 1;
    this.renderLogin(res, 200, this.keys.seal("tx", tx), client, redirectUri, lang);
  }

  async authorizePost(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    const lang = pickLang(req.headers["accept-language"]);
    const t = MESSAGES[lang];
    const form = await readParams(req, 16_384);
    const tx = form.tx ? this.keys.open<LoginTx>("tx", form.tx) : null;
    if (!tx || tx.e < this.nowSec()) {
      return sendHtml(res, 400, errorPage(lang, t.signInExpired, sentences(lang, t.pageExpired, t.startAgain)), pageHeaders(lang));
    }
    const client = await this.clients.resolve(tx.c, ip);
    if (!client) {
      return sendHtml(res, 400, errorPage(lang, t.cannotConnect, t.unknownClient), pageHeaders(lang));
    }
    if (form.action === "deny") {
      return redirect(res, this.authorizationResponse(tx.u, { error: "access_denied", error_description: "The user cancelled." }, tx.st));
    }
    if (!this.loginLimiter.hit(ip).ok) {
      return this.renderLogin(res, 429, form.tx!, client, tx.u, lang, t.errTooManyAttempts);
    }
    const apiKey = (form.api_key ?? "").trim();
    if (!looksLikeApiKey(apiKey)) {
      return this.renderLogin(res, 400, form.tx!, client, tx.u, lang, t.errNotAKey);
    }
    const status = await this.keyChecker.check(apiKey, { fresh: true });
    if (status === "invalid") {
      this.log.info("authorize.key_rejected", {});
      return this.renderLogin(res, 400, form.tx!, client, tx.u, lang, t.errKeyRejected);
    }
    if (status === "unavailable") {
      this.log.warn("authorize.upstream_unavailable", {});
      return this.renderLogin(res, 503, form.tx!, client, tx.u, lang, t.errUnreachable);
    }

    // The code is a random reference to a record in memory: nothing about the key travels in the URL.
    const code = AC + randomId(32);
    const stored = this.codes.put(
      code,
      { k: apiKey, c: sha256b64(client.client_id), r: tx.r, f: randomId(), u: tx.u, x: tx.x, e: this.nowSec() + this.cfg.codeTtl, ...(tx.ru ? { ru: true as const } : {}) },
      this.nowSec(),
    );
    if (!stored) {
      this.log.warn("authorize.codes_full", {});
      return this.renderLogin(res, 503, form.tx!, client, tx.u, lang, t.errBusy);
    }
    this.log.info("authorize.approved", { client_kind: client.kind, destination: destinationHost(tx.u) });
    redirect(res, this.authorizationResponse(tx.u, { code }, tx.st));
  }

  // ---------------- token endpoint ----------------

  async token(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    const send = (r: TokenResult, extra: Record<string, string> = {}) =>
      sendJson(res, r.status, r.body, { ...CORS_HEADERS, Pragma: "no-cache", ...extra });
    const err = (status: number, error: string, description: string, extra: Record<string, string> = {}) =>
      send({ status, body: { error, error_description: description } }, extra);

    const p = await readParams(req, 65_536);
    const basic = basicAuth(req);
    const clientId = basic?.id ?? p.client_id ?? assertionSubject(p);
    const secret = basic?.secret ?? p.client_secret;
    if (!clientId) return err(401, "invalid_client", "client_id is required.");
    const client = await this.clients.resolve(clientId, ip);
    if (!client || !this.clients.authenticate(client, secret)) {
      return err(401, "invalid_client", "Client authentication failed.", basic ? { "WWW-Authenticate": 'Basic realm="ipvrent"' } : {});
    }
    if (p.resource !== undefined && !this.acceptsResource(p.resource)) {
      return err(400, "invalid_target", "Unknown resource.");
    }
    const clientHash = sha256b64(client.client_id);

    if (p.grant_type === "authorization_code") {
      const code = p.code ?? "";
      const pending = code.startsWith(AC) ? this.codes.get(code, this.nowSec()) : null;
      if (!pending || pending.c !== clientHash) {
        return err(400, "invalid_grant", "The authorization code is invalid or expired.");
      }
      // RFC 6749 4.1.3: when the authorization request carried a redirect_uri, the exchange must
      // repeat it; when it did not, one that is sent must still match.
      if ((pending.ru || p.redirect_uri !== undefined) && p.redirect_uri !== pending.u) {
        return err(400, "invalid_grant", "redirect_uri does not match the authorization request.");
      }
      const verifier = p.code_verifier ?? "";
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || sha256b64(verifier) !== pending.x) {
        return err(400, "invalid_grant", "code_verifier does not match the code_challenge.");
      }
      // Spent only after the checks above, so someone holding a stolen code but not the verifier cannot
      // burn it before the real client redeems it. A second redemption ends what the first one started.
      if (pending.used) {
        this.store.revoke(pending.f);
        this.log.warn("token.code_reused", {});
        return err(400, "invalid_grant", "The authorization code was already used.");
      }
      pending.used = true;
      this.store.create(pending.f, this.nowSec() + this.cfg.refreshTtl);
      this.log.info("token.issued", { grant: "authorization_code", client_kind: client.kind });
      return send({ status: 200, body: this.issue({ k: pending.k, c: pending.c, r: pending.r, s: SCOPE, f: pending.f }, 0) });
    }

    if (p.grant_type === "refresh_token") {
      const claims = p.refresh_token?.startsWith(RT) ? this.keys.open<RefreshClaims>("rt", p.refresh_token.slice(RT.length)) : null;
      if (!claims || typeof claims.n !== "number" || claims.e < this.nowSec() || claims.c !== clientHash) {
        return err(400, "invalid_grant", "The refresh token is invalid or expired.");
      }
      const family = this.store.get(claims.f);
      if (!family || family.r) return err(400, "invalid_grant", "This sign-in has ended. Sign in again.");
      if (!this.refreshLimiter.hit(claims.f, this.now()).ok) return err(429, "too_many_requests", "Slow down.");

      const slot = `${claims.f}:${claims.n}`;
      const running = this.inflight.get(slot);
      if (running) return send(await running);
      const done = this.recent.get(slot);
      if (done && done.until > this.now()) return send(done.result);

      if (claims.n !== family.n) {
        if (claims.n === family.n - 1 && this.now() - family.t <= REUSE_GRACE_MS) {
          // The first answer is gone (a restart in between): refuse without ending the sign-in.
          return err(400, "invalid_grant", "The refresh token was already used.");
        }
        this.store.revoke(claims.f);
        this.log.warn("token.refresh_reused", {});
        return err(400, "invalid_grant", "The refresh token was already used. Sign in again.");
      }

      const work = this.rotate(claims, client.kind);
      this.inflight.set(slot, work);
      let result: TokenResult;
      try {
        result = await work;
      } finally {
        this.inflight.delete(slot);
      }
      if (result.status === 200) this.remember(slot, result);
      return send(result);
    }

    return err(400, "unsupported_grant_type", "Supported: authorization_code, refresh_token.");
  }

  // ---------------- revocation (RFC 7009) ----------------

  async revoke(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    const p = await readParams(req, 65_536);
    const basic = basicAuth(req);
    const clientId = basic?.id ?? p.client_id;
    const client = clientId ? await this.clients.resolve(clientId, ip) : null;
    if (!client || !this.clients.authenticate(client, basic?.secret ?? p.client_secret)) {
      return sendJson(res, 401, { error: "invalid_client" }, CORS_HEADERS);
    }
    const token = p.token ?? "";
    const claims = token.startsWith(RT)
      ? this.keys.open<RefreshClaims>("rt", token.slice(RT.length))
      : token.startsWith(AT)
        ? this.keys.open<AccessClaims>("at", token.slice(AT.length))
        : null;
    if (claims && claims.c === sha256b64(client.client_id)) {
      this.store.revoke(claims.f);
      this.log.info("token.revoked", {});
    }
    // RFC 7009: the answer is the same whether or not the token was known.
    sendJson(res, 200, {}, CORS_HEADERS);
  }

  // ---------------- resource server side ----------------

  /** Opens an access token for the MCP endpoint, or null if it is not one we accept. */
  verifyAccessToken(token: string): AccessClaims | null {
    if (!token.startsWith(AT)) return null;
    const c = this.keys.open<AccessClaims>("at", token.slice(AT.length));
    if (!c || c.e < this.nowSec() || c.r !== this.resourceId) return null;
    // An unknown family (its record expired, or the state was lost) is refused like a revoked one.
    const family = this.store.get(c.f);
    if (!family || family.r) return null;
    return c;
  }

  isOurToken(token: string): boolean {
    return token.startsWith(AT) || token.startsWith(RT) || token.startsWith(AC);
  }

  sweep(): void {
    const now = this.now();
    this.codes.sweep(Math.floor(now / 1000));
    for (const [k, v] of this.recent) if (v.until <= now) this.recent.delete(k);
    this.store.sweep();
  }

  // ---------------- internals ----------------

  private async rotate(claims: RefreshClaims, clientKind: string): Promise<TokenResult> {
    // The moment a deleted key stops working everywhere: the refresh asks ipv.rent.
    if ((await this.keyChecker.check(claims.k, { fresh: true })) === "invalid") {
      this.store.revoke(claims.f);
      this.log.info("token.key_revoked", {});
      return {
        status: 400,
        body: { error: "invalid_grant", error_description: "The ipv.rent API key behind this connection was deleted. Sign in again." },
      };
    }
    const next = claims.n + 1;
    this.store.rotate(claims.f, next, this.nowSec() + this.cfg.refreshTtl);
    this.log.info("token.issued", { grant: "refresh_token", client_kind: clientKind });
    return { status: 200, body: this.issue(claims, next) };
  }

  private remember(slot: string, result: TokenResult): void {
    const now = this.now();
    if (this.recent.size > 10_000) for (const [k, v] of this.recent) if (v.until <= now) this.recent.delete(k);
    this.recent.set(slot, { result, until: now + REUSE_GRACE_MS });
  }

  private issue(g: Grant, generation: number): Record<string, unknown> {
    const now = this.nowSec();
    const base: Grant = { k: g.k, c: g.c, r: this.resourceId, s: SCOPE, f: g.f };
    const access: AccessClaims = { ...base, e: now + this.cfg.accessTtl };
    const refresh: RefreshClaims = { ...base, e: now + this.cfg.refreshTtl, n: generation };
    // Which keys a leaked secret would expose: recorded as the digest ipv.rent stores, never the key.
    this.store.recordKey(this.keys.fingerprints()[0]!, sha256hex(g.k));
    return {
      access_token: AT + this.keys.seal("at", access),
      token_type: "Bearer",
      expires_in: this.cfg.accessTtl,
      refresh_token: RT + this.keys.seal("rt", refresh),
      scope: SCOPE,
    };
  }

  // An unknown client is the one failure the reader can fix (add the connection again); everything
  // else is the app's mistake, named for its developer.
  private async resolveClientAndRedirect(
    clientId: string | null,
    requested: string | null,
    ip: string,
  ): Promise<{ client: ClientInfo; redirectUri: string } | { unknown: true } | { detail: string }> {
    if (!clientId) return { detail: "no client_id" };
    const client = await this.clients.resolve(clientId, ip);
    if (!client) return { unknown: true };
    if (requested !== null) {
      if (!client.redirect_uris.some((r) => redirectMatches(requested, r))) {
        return { detail: "redirect_uri is not registered for this app" };
      }
      return { client, redirectUri: requested };
    }
    if (client.redirect_uris.length === 1) return { client, redirectUri: client.redirect_uris[0]! };
    return { detail: "no redirect_uri" };
  }

  // RFC 9207: `iss` on every authorization response, success or error, so a client talking to several
  // servers can tell which one answered.
  private authorizationResponse(redirectUri: string, params: Record<string, string>, state?: string): string {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (state !== undefined) u.searchParams.set("state", state);
    u.searchParams.set("iss", this.cfg.publicUrl);
    return u.toString();
  }

  private renderLogin(res: ServerResponse, status: number, tx: string, client: ClientInfo, redirectUri: string, lang: Lang, error?: string): void {
    const utm = "utm_source=mcp&utm_medium=oauth&utm_campaign=connector";
    sendHtml(
      res,
      status,
      loginPage({
        tx,
        clientName: client.client_name ?? null,
        clientHost: client.host,
        destination: describeRedirect(redirectUri, lang),
        keysUrl: withQuery(this.cfg.keysUrl, utm),
        signupUrl: withQuery(this.cfg.signupUrl, utm),
        lang,
        error,
      }),
      pageHeaders(lang),
    );
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000);
  }

  private acceptsResource(raw: string): boolean {
    const c = canonicalResource(raw);
    return c !== null && this.acceptedResources.has(c);
  }
}

// RFC 8707 resource identifiers compared in one form: lower-case scheme and host (URL does that), no
// default port, no trailing slash, no query or fragment.
export function canonicalResource(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.hash || u.search || u.username || u.password) return null;
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

// A metadata-document client may declare private_key_jwt and send a client assertion instead of a
// client_id. We advertise only "none", so the assertion is not verified: it is read for the client id
// alone, and the client is held to PKCE like every public client.
function assertionSubject(p: Record<string, string>): string | undefined {
  if (p.client_assertion_type !== "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" || !p.client_assertion) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(p.client_assertion.split(".")[1] ?? "", "base64url").toString("utf8")) as { sub?: unknown };
    return typeof payload.sub === "string" && payload.sub.startsWith("https://") ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}

// The query goes before any #fragment: appended at the end it would land inside the fragment, where
// the dashboard never reads it.
export function withQuery(url: string, query: string): string {
  const u = new URL(url);
  for (const [k, v] of new URLSearchParams(query)) u.searchParams.append(k, v);
  return u.toString();
}

function destinationHost(redirectUri: string): string {
  try {
    const u = new URL(redirectUri);
    return u.protocol === "http:" ? "loopback" : u.protocol === "https:" ? u.hostname : u.protocol;
  } catch {
    return "invalid";
  }
}

