import fs from "node:fs";
import { DEFAULT_API_BASE } from "../config.js";
import { rotationOrigins } from "../server.js";

export interface HostedConfig {
  /** Issuer and base of every endpoint, e.g. https://mcp.ipv.rent - no trailing slash. */
  publicUrl: string;
  /** The protected resource: the MCP endpoint, e.g. https://mcp.ipv.rent/mcp. Tokens are bound to it. */
  resource: string;
  apiBase: string;
  host: string;
  port: number;
  /** Seal tokens and sign-in state. The first seals; the rest only open (rotation). */
  secrets: string[];
  /** Sign registered client ids. Separate, so rotating `secrets` does not unregister every client. */
  clientIdSecrets: string[];
  /** Where revocations and token generations are kept across restarts; null = memory only. */
  stateDir: string | null;
  accessTtl: number;
  refreshTtl: number;
  codeTtl: number;
  loginTtl: number;
  /** Key submissions per address per 10 minutes on the sign-in page. */
  loginAttempts: number;
  /** Header the reverse proxy puts the caller's address in; null = the socket address. */
  clientIpHeader: string | null;
  signupUrl: string;
  keysUrl: string;
  docsUrl: string;
  rotationOrigins: string[];
}

export function loadHostedConfig(env: NodeJS.ProcessEnv = process.env): HostedConfig {
  const publicUrl = required(env, "MCP_PUBLIC_URL").replace(/\/+$/, "");
  const u = new URL(publicUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !loopback) {
    throw new Error("MCP_PUBLIC_URL must be https (http is accepted only for localhost).");
  }
  if (u.pathname !== "/" || u.search || u.hash) {
    throw new Error("MCP_PUBLIC_URL must be an origin without a path, e.g. https://mcp.ipv.rent");
  }
  const secret = secretValue(env, "MCP_TOKEN_SECRET");
  if (!secret) throw new Error("MCP_TOKEN_SECRET_FILE (or MCP_TOKEN_SECRET) is required.");
  checkSecret("MCP_TOKEN_SECRET", secret);
  const previous = secretValue(env, "MCP_TOKEN_SECRET_PREVIOUS");
  if (previous) checkSecret("MCP_TOKEN_SECRET_PREVIOUS", previous);
  const secrets = previous ? [secret, previous] : [secret];

  const clientIdSecret = secretValue(env, "MCP_CLIENT_ID_SECRET");
  if (clientIdSecret) checkSecret("MCP_CLIENT_ID_SECRET", clientIdSecret);

  const apiBase = (env.IPVRENT_API_BASE ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const stateDir = env.MCP_STATE_DIR?.trim() || null;

  return {
    publicUrl,
    resource: `${publicUrl}/mcp`,
    apiBase,
    host: env.MCP_HOST ?? "0.0.0.0",
    port: int(env.MCP_PORT, 8080),
    secrets,
    // Without its own secret the client-id key falls back to the token secrets, so a token secret
    // rotation then also unregisters dynamically registered clients once the previous one is dropped.
    clientIdSecrets: clientIdSecret ? [clientIdSecret] : secrets,
    stateDir,
    accessTtl: int(env.MCP_ACCESS_TOKEN_TTL, 3600),
    refreshTtl: int(env.MCP_REFRESH_TOKEN_TTL, 14 * 24 * 3600),
    codeTtl: 120,
    loginTtl: 15 * 60,
    loginAttempts: int(env.MCP_LOGIN_ATTEMPTS, 10),
    clientIpHeader: env.MCP_CLIENT_IP_HEADER?.trim().toLowerCase() || null,
    signupUrl: pageUrl(env, "MCP_SIGNUP_URL", "https://app.ipv.rent/register"),
    keysUrl: pageUrl(env, "MCP_KEYS_URL", "https://app.ipv.rent/profile"),
    docsUrl: pageUrl(env, "MCP_DOCS_URL", "https://ipv.rent"),
    rotationOrigins: rotationOrigins(apiBase, env.IPVRENT_ROTATION_ORIGINS),
  };
}

// A secret comes from <NAME>_FILE (a mounted file, the production way: it stays out of `docker
// inspect` and the process environment) or from <NAME> itself (development). Never both.
function secretValue(env: NodeJS.ProcessEnv, name: string): string | null {
  const file = env[`${name}_FILE`]?.trim();
  const direct = env[name]?.trim();
  if (file && direct) throw new Error(`Set ${name}_FILE or ${name}, not both.`);
  if (!file) return direct || null;
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error(`${name}_FILE cannot be read.`);
  }
  return raw.trim() || null;
}

function checkSecret(name: string, value: string): void {
  if (value.length < 32) throw new Error(`${name} must be at least 32 characters (use \`openssl rand -base64 48\`).`);
}

// A link the sign-in page shows: checked at startup, so a typo fails the deploy instead of every
// sign-in page.
function pageUrl(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const v = env[name]?.trim() || fallback;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`${name} must be an absolute https URL.`);
  }
  if (u.protocol !== "https:") throw new Error(`${name} must be an absolute https URL.`);
  return v;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`${name} is required.`);
  return v;
}

function int(v: string | undefined, fallback: number): number {
  if (v === undefined || v.trim() === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Expected a positive integer, got "${v}".`);
  return n;
}
