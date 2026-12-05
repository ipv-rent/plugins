import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { IpvrentClient } from "./client.js";
import { loadConfig } from "./config.js";
import { LocalRuntime, registerTools, type Mode } from "./tools.js";
import { VERSION } from "./version.js";

const INSTRUCTIONS = [
  "ipv.rent proxies: residential (billed per GB); ISP, datacenter IPv4 and mobile (fixed addresses for a fixed period).",
  "Typical flow: ipvrent_account to find a fitting package (residential with traffic left serves any country; an ISP, IPv4 or mobile package serves its own country), then ipvrent_connection for ready proxy URLs.",
  "ipvrent_provision spends money from the account balance: quote first with ipvrent_quote and get the user's explicit confirmation.",
  "What the API key may do is fixed when the key is created (permissions such as packages:write); a 403 names the missing permission.",
].join(" ");

// The same title, site and icons as the registry entry (server.json): clients that show a server's
// name and icon from `initialize` show the listing's.
export const SERVER_INFO = {
  name: "ipvrent",
  title: "ipv.rent",
  version: VERSION,
  websiteUrl: "https://ipv.rent",
  icons: [
    { src: "https://ipv.rent/icon-192.png", mimeType: "image/png", sizes: ["192x192"] },
    { src: "https://ipv.rent/favicon.svg", mimeType: "image/svg+xml", sizes: ["any"] },
  ],
};

export interface BuildOptions {
  mode: Mode;
  client: IpvrentClient;
  rotationOrigins: string[];
  geoLookupUrl?: string;
  local?: LocalRuntime;
}

// Builds the MCP server with the tools for one mode registered. Kept separate from any transport so
// the stdio entry, the HTTP entry and the tests construct it the same way.
export function buildServer(opts: BuildOptions): McpServer {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });
  registerTools(server, opts);
  return server;
}

// The local (stdio) flavour: key from IPVRENT_API_KEY, forwarders and browsers live in this process.
export function buildLocalServer(): { server: McpServer; runtime: LocalRuntime } {
  const config = loadConfig();
  const client = new IpvrentClient({
    apiBase: config.apiBase,
    apiKey: config.apiKey,
    channel: "local",
    missingKeyHint:
      "No ipv.rent API key is configured. Set IPVRENT_API_KEY (create a key at https://app.ipv.rent/profile) and restart the session, or use the hosted ipv.rent connector.",
    rejectedKeyHint:
      "ipv.rent rejected the API key in IPVRENT_API_KEY: it is wrong, revoked or expired. Create a new key at https://app.ipv.rent/profile.",
  });
  const runtime = new LocalRuntime();
  const server = buildServer({
    mode: "local",
    client,
    rotationOrigins: rotationOrigins(config.apiBase, process.env.IPVRENT_ROTATION_ORIGINS),
    geoLookupUrl: config.geoLookupUrl,
    local: runtime,
  });
  return { server, runtime };
}

// Rotation links live on the same origin as the API unless configured otherwise. Only https, or http
// to this machine (tests, an engine running locally): an internal address such as http://nginx would
// let a link pasted by a user make the hosted server send a GET inside its own network.
export function rotationOrigins(apiBase: string, extra?: string): string[] {
  const origins = new Set<string>();
  const api = new URL(apiBase);
  if (isRotationOrigin(api)) origins.add(api.origin);
  for (const o of (extra ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const u = new URL(o);
    if (!isRotationOrigin(u)) throw new Error(`IPVRENT_ROTATION_ORIGINS: ${u.origin} must be https.`);
    origins.add(u.origin);
  }
  return [...origins];
}

function isRotationOrigin(u: URL): boolean {
  return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
}
