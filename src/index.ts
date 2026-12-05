#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildLocalServer } from "./server.js";

// Local entry point: an MCP client launches this over stdio. The API key is read from the
// IPVRENT_API_KEY environment variable; without it only the keyless helpers are offered.
async function main(): Promise<void> {
  const { server, runtime } = buildLocalServer();
  const transport = new StdioServerTransport();
  // Forwarders and browsers started by this process must not outlive the session that asked for them.
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void runtime.stop().finally(() => process.exit(0));
  };
  transport.onclose = shutdown;
  process.stdin.on("end", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await server.connect(transport);
}

main().catch((err) => {
  console.error("ipvrent MCP server failed to start:", (err as Error).message);
  process.exit(1);
});
