#!/usr/bin/env node
import { loadHostedConfig } from "./config.js";
import { Keyring } from "./crypto.js";
import { readKeyDigests } from "./state.js";

// Prints the SHA-256 digests of the ipv.rent API keys that were sealed into tokens with the secrets
// this server is configured with - the keys a leak of those secrets exposes. ipv.rent stores the
// same digest for every key (api_keys.secret_digest), so the list matches rows there directly.
//
//   node dist/http/affected-keys.js          keys sealed with MCP_TOKEN_SECRET or MCP_TOKEN_SECRET_PREVIOUS
//   node dist/http/affected-keys.js --all    every key the state directory has seen, under any secret
//
// Digests go to stdout, one per line; counts go to stderr. Nothing secret is printed.
function main(): void {
  const all = process.argv.includes("--all");
  const cfg = loadHostedConfig();
  if (!cfg.stateDir) {
    process.stderr.write("affected-keys: MCP_STATE_DIR is not set, so no keys were recorded.\n");
    process.exit(1);
  }
  const bySecret = readKeyDigests(cfg.stateDir);
  const configured = new Keyring(cfg.secrets).fingerprints();
  const wanted = all ? [...bySecret.keys()] : configured;
  const digests = new Set<string>();
  for (const fp of wanted) {
    const set = bySecret.get(fp);
    const role = fp === configured[0] ? "current" : configured.includes(fp) ? "previous" : "retired";
    process.stderr.write(`secret ${fp} (${role}): ${set?.size ?? 0} keys\n`);
    for (const d of set ?? []) digests.add(d);
  }
  for (const d of [...digests].sort()) process.stdout.write(`${d}\n`);
  process.stderr.write(`total: ${digests.size} keys\n`);
}

try {
  main();
} catch (e) {
  process.stderr.write(`affected-keys: ${(e as Error).message}\n`);
  process.exit(1);
}
