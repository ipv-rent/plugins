#!/usr/bin/env node
import http from "node:http";
import { createApp } from "./app.js";
import { loadHostedConfig } from "./config.js";
import { Logger } from "./log.js";
import { VERSION } from "../version.js";

// Hosted entry point: Streamable HTTP MCP at /mcp plus the OAuth endpoints that sign a user in with
// their ipv.rent API key. Configuration comes from the environment (see config.ts).
const log = new Logger();
let cfg;
try {
  cfg = loadHostedConfig();
} catch (e) {
  // Config errors name the variable, never its value.
  process.stderr.write(`ipvrent-mcp-http: ${(e as Error).message}\n`);
  process.exit(1);
}

let app;
try {
  app = createApp(cfg, { log });
} catch (e) {
  // The state directory is the only thing here that touches the disk.
  process.stderr.write(`ipvrent-mcp-http: MCP_STATE_DIR cannot be used (${(e as NodeJS.ErrnoException).code ?? "error"}).\n`);
  process.exit(1);
}
const server = http.createServer((req, res) => app.handle(req, res));
server.headersTimeout = 10_000;
server.requestTimeout = 60_000;
// Longer than the reverse proxy's idle timeout, so the proxy closes idle connections first.
server.keepAliveTimeout = 65_000;

const sweep = setInterval(() => app.sweep(), 10 * 60_000);
sweep.unref();

server.listen(cfg.port, cfg.host, () => {
  log.info("started", {
    version: VERSION,
    public_url: cfg.publicUrl,
    api_base: cfg.apiBase,
    port: cfg.port,
    client_ip_header: cfg.clientIpHeader,
    previous_secret: cfg.secrets.length > 1,
    separate_client_id_secret: cfg.clientIdSecrets !== cfg.secrets,
    state_dir: cfg.stateDir !== null,
    sign_ins: app.store.size,
  });
  if (!cfg.stateDir) {
    log.warn("no_state_dir", {
      hint: "Without MCP_STATE_DIR every restart ends every sign-in: users have to connect again.",
    });
  }
  if (!cfg.clientIpHeader) {
    log.warn("no_client_ip_header", {
      hint: "Behind a reverse proxy set MCP_CLIENT_IP_HEADER, or every visitor shares one rate limit.",
    });
  }
});

const shutdown = () => {
  log.info("stopping", {});
  server.close(() => {
    app.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
