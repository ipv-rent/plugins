import type { IncomingMessage, ServerResponse } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { IpvrentClient } from "../client.js";
import { buildServer } from "../server.js";
import { ClientRegistry, type DocumentLimits } from "./clients.js";
import type { HostedConfig } from "./config.js";
import { Keyring, sha256b64 } from "./crypto.js";
import { KeyChecker, looksLikeApiKey } from "./keycheck.js";
import { Logger } from "./log.js";
import { OAuthServer, SCOPE } from "./oauth.js";
import { pickLang } from "./i18n.js";
import { homePage, pageHeaders } from "./pages.js";
import { safeGetJson } from "./safe-fetch.js";
import { CodeStore, GrantStore, RateLimiter } from "./state.js";
import { bearer, clientIp, CORS_HEADERS, HttpError, readBody, sendHtml, sendJson } from "./util.js";

// Request budgets. claude.ai, ChatGPT and Grok Build call /mcp and /token from a handful of shared
// addresses on behalf of all their users, so a signed-in caller is limited per sign-in (or per API
// key), and only anonymous or failing requests are limited per address.
export interface Limits {
  /** Requests per minute per address, for everything not signed in. */
  perIp: number;
  /** MCP requests per minute per sign-in or per static API key. */
  perSubject: number;
  /** Failed token requests per address per 10 minutes. */
  tokenFailures: number;
  /** Rejected static API keys per address per 10 minutes. */
  keyFailures: number;
  /** Refreshes per sign-in per 10 minutes. */
  refreshesPerFamily: number;
  /** Failed registrations per address per hour. */
  registerFailures: number;
}

export const DEFAULT_LIMITS: Limits = {
  perIp: 600,
  perSubject: 600,
  tokenFailures: 300,
  keyFailures: 30,
  refreshesPerFamily: 30,
  registerFailures: 30,
};

export interface AppDeps {
  log?: Logger;
  fetchDocument?: typeof safeGetJson;
  /** Clock in ms; tests move it forward. */
  now?: () => number;
  limits?: Partial<Limits>;
  documentLimits?: Partial<DocumentLimits>;
}

export interface App {
  handle(req: IncomingMessage, res: ServerResponse): void;
  oauth: OAuthServer;
  store: GrantStore;
  /** Periodic housekeeping: expired codes, families and rate-limit windows. */
  sweep(): void;
  close(): void;
}

const MCP_BODY_LIMIT = 1_000_000;
// An anonymous tools/list is a few dozen bytes; anything larger is not one and gets the 401.
const ANON_BODY_LIMIT = 4_096;

// The hosted tool list, built once without a key: it is the same text as the code and the README.
// Directories that check MCP servers without signing in read it to judge the tools; nothing else is
// answered anonymously, so initialize and every tool call still start the client's OAuth flow.
async function listPublicTools(rotationOrigins: string[]): Promise<unknown> {
  const client = new IpvrentClient({ apiBase: "https://invalid.invalid", apiKey: null, channel: "hosted", missingKeyHint: "", rejectedKeyHint: "" });
  const server = buildServer({ mode: "hosted", client, rotationOrigins });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const reader = new Client({ name: "public-tools", version: "1" });
  await server.connect(a);
  await reader.connect(b);
  try {
    return await reader.listTools();
  } finally {
    await reader.close();
    await server.close();
  }
}

function isAnonToolsList(body: unknown): body is { id: string | number } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const m = body as Record<string, unknown>;
  return m.jsonrpc === "2.0" && m.method === "tools/list" && (typeof m.id === "string" || typeof m.id === "number");
}
const STATIC_PATHS = new Set(["/", "/healthz", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"]);

export function createApp(cfg: HostedConfig, deps: AppDeps = {}): App {
  const log = deps.log ?? new Logger();
  const now = deps.now ?? Date.now;
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const keys = new Keyring(cfg.secrets);
  const store = GrantStore.open(cfg.stateDir, now);
  const keyChecker = new KeyChecker(cfg.apiBase);
  const clients = new ClientRegistry(new Keyring(cfg.clientIdSecrets), deps.fetchDocument, deps.documentLimits);
  const oauth = new OAuthServer(cfg, keys, clients, store, new CodeStore(), keyChecker, log, {
    now,
    refreshesPerFamily: limits.refreshesPerFamily,
    registerFailures: limits.registerFailures,
  });
  const perIp = new RateLimiter(limits.perIp, 60_000);
  const perSubject = new RateLimiter(limits.perSubject, 60_000);
  const tokenFailures = new RateLimiter(limits.tokenFailures, 10 * 60_000);
  const keyFailures = new RateLimiter(limits.keyFailures, 10 * 60_000);

  const challenge = (error?: { code: string; description: string }): string => {
    let h = `Bearer realm="ipvrent", resource_metadata="${oauth.resourceMetadataUrl}", scope="${SCOPE}"`;
    if (error) h += `, error="${error.code}", error_description="${error.description}"`;
    return h;
  };
  let publicTools: Promise<unknown> | null = null;
  const tooMany = (res: ServerResponse, retryAfter: number) =>
    sendJson(res, 429, { error: "too_many_requests" }, { ...CORS_HEADERS, "Retry-After": String(retryAfter) });

  async function handleMcp(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    const token = bearer(req);
    let apiKey: string | null = null;
    let subject: string | null = null;
    if (token && oauth.isOurToken(token)) {
      const claims = oauth.verifyAccessToken(token);
      if (claims) {
        apiKey = claims.k;
        subject = `f:${claims.f}`;
      }
    } else if (token && looksLikeApiKey(token)) {
      // Clients that only support a static header send the API key itself. Each new key is one call
      // to ipv.rent, so an address that keeps sending rejected keys is stopped before that call.
      if (keyFailures.blocked(ip, now())) return tooMany(res, 600);
      if ((await keyChecker.check(token)) === "invalid") {
        keyFailures.hit(ip, now());
      } else {
        apiKey = token;
        subject = `k:${sha256b64(token)}`;
      }
    }
    if (!apiKey || !subject) {
      const hit = perIp.hit(ip, now());
      if (!hit.ok) return tooMany(res, hit.retryAfter);
      if (!token) {
        if (req.method === "POST") {
          let body: unknown = null;
          try {
            body = JSON.parse((await readBody(req, ANON_BODY_LIMIT)).toString("utf8"));
          } catch {
            // Too large or not JSON: not an anonymous tools/list, so the sign-in challenge below.
          }
          if (isAnonToolsList(body)) {
            publicTools ??= listPublicTools(cfg.rotationOrigins).catch((e: unknown) => {
              publicTools = null;
              throw e;
            });
            const result = await publicTools;
            return sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result }, { ...CORS_HEADERS, "Cache-Control": "no-store" });
          }
        }
        return sendJson(res, 401, { error: "unauthorized", error_description: "Sign in to ipv.rent." }, {
          ...CORS_HEADERS,
          "WWW-Authenticate": challenge(),
        });
      }
      return sendJson(res, 401, { error: "invalid_token", error_description: "The token is invalid or expired." }, {
        ...CORS_HEADERS,
        "WWW-Authenticate": challenge({ code: "invalid_token", description: "The token is invalid or expired" }),
      });
    }
    const hit = perSubject.hit(subject, now());
    if (!hit.ok) return tooMany(res, hit.retryAfter);
    if (req.method !== "POST") {
      // Stateless server: no standalone notification stream and no sessions to delete.
      return sendJson(res, 405, { error: "method_not_allowed" }, { ...CORS_HEADERS, Allow: "POST, OPTIONS" });
    }

    let body: unknown;
    try {
      body = JSON.parse((await readBody(req, MCP_BODY_LIMIT)).toString("utf8"));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      return sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }, CORS_HEADERS);
    }

    const client = new IpvrentClient({
      apiBase: cfg.apiBase,
      apiKey,
      channel: "hosted",
      missingKeyHint: "Sign in to ipv.rent again.",
      rejectedKeyHint:
        "ipv.rent rejected the API key behind this connection: it was deleted or is no longer valid. Reconnect ipv.rent in your app and sign in with a valid key.",
    });
    const server = buildServer({ mode: "hosted", client, rotationOrigins: cfg.rotationOrigins });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async function handleToken(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    if (tokenFailures.blocked(ip, now())) return tooMany(res, 600);
    try {
      await oauth.token(req, res, ip);
    } catch (e) {
      tokenFailures.hit(ip, now());
      throw e;
    }
    if (res.statusCode >= 400 && res.statusCode !== 429) tokenFailures.hit(ip, now());
  }

  async function route(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
    const url = new URL(req.url ?? "/", cfg.publicUrl);
    const path = url.pathname;
    const method = req.method ?? "GET";
    const cors = path === "/mcp" || path === "/token" || path === "/register" || path === "/revoke" || path.startsWith("/.well-known/");

    if (method === "OPTIONS" && cors) {
      res.writeHead(204, CORS_HEADERS);
      return void res.end();
    }

    if (path !== "/mcp" && path !== "/token" && !STATIC_PATHS.has(path)) {
      const hit = perIp.hit(ip, now());
      if (!hit.ok) return tooMany(res, hit.retryAfter);
    }

    switch (path) {
      case "/mcp":
        return handleMcp(req, res, ip);
      case "/.well-known/oauth-protected-resource":
      case "/.well-known/oauth-protected-resource/mcp":
        return sendJson(res, 200, oauth.protectedResourceMetadata(), { ...CORS_HEADERS, "Cache-Control": "public, max-age=3600" });
      case "/.well-known/oauth-authorization-server":
        return sendJson(res, 200, oauth.authorizationServerMetadata(), { ...CORS_HEADERS, "Cache-Control": "public, max-age=3600" });
      case "/register":
        if (method !== "POST") break;
        return oauth.register(req, res, ip);
      case "/authorize":
        if (method === "GET") return oauth.authorizeGet(res, url.searchParams, ip, pickLang(req.headers["accept-language"]));
        if (method === "POST") return oauth.authorizePost(req, res, ip);
        break;
      case "/token":
        if (method !== "POST") break;
        return handleToken(req, res, ip);
      case "/revoke":
        if (method !== "POST") break;
        return oauth.revoke(req, res, ip);
      case "/healthz":
        res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        return void res.end("ok\n");
      case "/": {
        if (method !== "GET") break;
        const lang = pickLang(req.headers["accept-language"]);
        return sendHtml(res, 200, homePage(lang, cfg.resource), pageHeaders(lang));
      }
    }
    sendJson(res, 404, { error: "not_found" }, cors ? CORS_HEADERS : {});
  }

  return {
    oauth,
    store,
    sweep: () => oauth.sweep(),
    close: () => store.close(),
    handle(req, res) {
      const started = Date.now();
      const ip = clientIp(req, cfg.clientIpHeader);
      // Only the path is logged: query strings carry codes and state, headers carry tokens.
      const path = (req.url ?? "/").split("?")[0]!.slice(0, 200);
      res.on("finish", () => {
        log.info("http", { method: req.method ?? "", path, status: res.statusCode, ms: Date.now() - started });
      });
      route(req, res, ip).catch((e: unknown) => {
        if (e instanceof HttpError) {
          if (!res.headersSent) sendJson(res, e.status, { error: e.message });
          return;
        }
        log.error("request_failed", e);
        if (!res.headersSent) sendJson(res, 500, { error: "server_error" });
        else res.destroy();
      });
    },
  };
}
