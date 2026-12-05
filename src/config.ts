// Runtime config for the LOCAL (stdio) server, read once at startup. The API key is the user's own,
// created in the ipv.rent dashboard; it is never bundled. Without it the local server offers only the
// keyless helpers (my IP, a browser or a fetch through a proxy URL the user already has).
export interface Config {
  apiBase: string;
  apiKey: string | null;
  geoLookupUrl: string;
}

export const DEFAULT_API_BASE = "https://ipv.rent/api/v1";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiBase = (env.IPVRENT_API_BASE ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const apiKey = env.IPVRENT_API_KEY?.trim() || null;
  // The landing page's own IP tool (no account needed). Overridable so tests never reach production.
  const geoLookupUrl = env.IPVRENT_IPINFO_URL ?? "https://ipv.rent/api/tools/ip";
  return { apiBase, apiKey, geoLookupUrl };
}
