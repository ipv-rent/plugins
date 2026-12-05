import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, type App, type AppDeps } from "../../src/http/app.js";
import { loadHostedConfig } from "../../src/http/config.js";
import { Logger } from "../../src/http/log.js";

export interface Hosted {
  base: string;
  port: number;
  app: App;
  logs: string[];
  close(): Promise<void>;
}

export const TEST_SECRET = "test-secret-that-is-long-enough-0123456789";

/** Starts the hosted app. `port` lets a test start a second instance where the first one was: a restart. */
export async function startHosted(
  apiBase: string,
  deps: Omit<AppDeps, "log"> = {},
  env: Record<string, string> = {},
  port = 0,
): Promise<Hosted> {
  const logs: string[] = [];
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
  const actual = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${actual}`;
  const settings: Record<string, string> = {
    MCP_PUBLIC_URL: base,
    IPVRENT_API_BASE: apiBase,
    IPVRENT_ROTATION_ORIGINS: "https://ipv.rent",
    MCP_LOGIN_ATTEMPTS: "1000",
    ...env,
  };
  if (!settings.MCP_TOKEN_SECRET_FILE && settings.MCP_TOKEN_SECRET === undefined) settings.MCP_TOKEN_SECRET = TEST_SECRET;
  const cfg = loadHostedConfig(settings);
  const app = createApp(cfg, { ...deps, log: new Logger((l) => logs.push(l)) });
  server.on("request", (req, res) => app.handle(req, res));
  return {
    base,
    port: actual,
    app,
    logs,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => {
          app.close();
          // Lets fetch's connection pool see the closed sockets before a test talks to a restarted server.
          setTimeout(r, 25);
        });
      }),
  };
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export async function register(base: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}/register`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
}

export function extractTx(html: string): string {
  const m = /name="tx" value="([^"]+)"/.exec(html);
  if (!m) throw new Error("no tx in page");
  return m[1]!.replace(/&amp;/g, "&");
}

export async function authorizePage(base: string, params: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}/authorize?${new URLSearchParams(params)}`, { redirect: "manual", headers });
}

export async function submitLogin(base: string, tx: string, apiKey: string, action = "approve", headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams({ tx, api_key: apiKey, action }),
  });
}

export async function refresh(base: string, s: { clientId: string }, refreshToken: string, headers: Record<string, string> = {}): Promise<Response> {
  return tokenRequest(base, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: s.clientId }, headers);
}

export async function tokenRequest(base: string, params: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(params),
  });
}

// One JSON-RPC call to the stateless MCP endpoint, as a Streamable HTTP client sends it.
export async function mcpCall(
  base: string,
  token: string | null,
  method: string,
  params: unknown = {},
  id = 1,
  extra: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    ...extra,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "Mcp-Protocol-Version": "2025-11-25",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
}

export interface SignedIn {
  clientId: string;
  tokens: { access_token: string; refresh_token: string; [k: string]: unknown };
  redirectUri: string;
}

export async function signIn(
  base: string,
  apiKey: string,
  redirectUri = "https://claude.ai/api/mcp/auth_callback",
  headers: Record<string, string> = {},
): Promise<SignedIn> {
  const reg = (await (await register(base, { redirect_uris: [redirectUri], token_endpoint_auth_method: "none", client_name: "Test client" }, headers)).json()) as {
    client_id: string;
  };
  const { verifier, challenge } = pkce();
  const page = await authorizePage(base, {
    response_type: "code",
    client_id: reg.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-1",
    resource: `${base}/mcp`,
  }, headers);
  const tx = extractTx(await page.text());
  const approved = await submitLogin(base, tx, apiKey, "approve", headers);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const tokens = (await (
    await tokenRequest(base, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      resource: `${base}/mcp`,
    }, headers)
  ).json()) as SignedIn["tokens"];
  if (typeof tokens.access_token !== "string") throw new Error(`sign-in failed: ${JSON.stringify(tokens)}`);
  return { clientId: reg.client_id, tokens, redirectUri };
}
