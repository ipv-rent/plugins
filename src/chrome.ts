import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApiError } from "./client.js";

export interface LaunchedBrowser {
  pid: number;
  binary: string;
  userDataDir: string;
  temporaryProfile: boolean;
  /** `http://127.0.0.1:<port>` - what chromium.connectOverCDP() and Playwright MCP's --cdp-endpoint take. */
  cdpHttp: string;
  /** `ws://127.0.0.1:<port>/devtools/browser/<id>` - what `playwriter session new --direct` takes. */
  cdpWebSocket: string;
  stop(): Promise<void>;
}

export interface LaunchOptions {
  proxyServer: string;
  userDataDir?: string;
  headless?: boolean;
  url?: string;
  /** Unpacked extension to load. Chromium and Chrome for Testing honour it; Google Chrome 137+ does not. */
  extensionDir?: string;
}

// Chrome-family binaries in the usual install locations. IPVRENT_CHROME_PATH wins over all of them.
// Never a path from a tool call: whatever the model names would be started as a program.
export function findChrome(): string | null {
  const fromEnv = process.env.IPVRENT_CHROME_PATH;
  if (fromEnv) return fs.existsSync(fromEnv) ? fromEnv : null;
  const candidates: string[] =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ]
      : process.platform === "win32"
        ? [
            path.join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
            path.join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
            path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
          ];
  return candidates.find((c) => c && fs.existsSync(c)) ?? null;
}

// Start a SEPARATE Chrome - its own profile directory, never the person's everyday one - whose every
// request goes through `proxyServer`. Remote debugging is on so Playwright, Playwright MCP and
// Playwriter can attach to it; Chrome binds that port to loopback.
export async function launchChrome(opts: LaunchOptions): Promise<LaunchedBrowser> {
  const binary = findChrome();
  if (!binary) {
    throw new ApiError(0, "chrome_not_found", "Chrome was not found. Install Google Chrome or Chromium, or set IPVRENT_CHROME_PATH.");
  }
  const ext = opts.extensionDir ? path.resolve(opts.extensionDir) : null;
  if (ext && !fs.existsSync(path.join(ext, "manifest.json"))) throw new ApiError(0, "bad_extension_dir", "extension_dir has no manifest.json.");
  const temporaryProfile = !opts.userDataDir;
  const userDataDir = opts.userDataDir ? claimProfileDir(opts.userDataDir) : fs.mkdtempSync(path.join(os.tmpdir(), "ipvrent-chrome-"));
  const portFile = path.join(userDataDir, "DevToolsActivePort");
  fs.rmSync(portFile, { force: true });

  const args = [
    `--user-data-dir=${userDataDir}`,
    `--proxy-server=${opts.proxyServer}`,
    // WebRTC can otherwise open UDP straight from the machine and show its real address next to the
    // proxy's - the opposite of "see the page as a user in that country".
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    // Chrome's own traffic - component and Safe Browsing updates, model downloads, sync - would go
    // through the proxy too, and residential traffic is paid per gigabyte.
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
  ];
  if (ext) args.push(`--disable-extensions-except=${ext}`, `--load-extension=${ext}`);
  if (opts.headless) args.push("--headless=new");
  args.push(opts.url ?? "about:blank");

  const child = spawn(binary, args, { detached: true, stdio: "ignore" });
  child.unref();
  if (!child.pid) throw new ApiError(0, "chrome_failed", "Chrome did not start.");
  const pid = child.pid;

  // Chrome writes the port it picked (and the browser target path) once DevTools is listening.
  const deadline = Date.now() + 15_000;
  let port = "";
  let wsPath = "";
  while (Date.now() < deadline) {
    try {
      const [p, w] = fs.readFileSync(portFile, "utf8").split("\n");
      if (p && w) {
        port = p.trim();
        wsPath = w.trim();
        break;
      }
    } catch {
      // not written yet
    }
    // A detached child's exit event is not always delivered, so ask the OS.
    if (!running(child) || !isAlive(pid)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!port) {
    const exited = !running(child) || !isAlive(pid);
    terminate(child);
    if (temporaryProfile) fs.rmSync(userDataDir, { recursive: true, force: true });
    throw new ApiError(
      0,
      "chrome_failed",
      exited
        ? "Chrome exited right after starting. If another Chrome already uses this profile_dir, close it or pick another directory."
        : "Chrome started but did not open its debugging port within 15 seconds.",
    );
  }

  return {
    pid,
    binary,
    userDataDir,
    temporaryProfile,
    cdpHttp: `http://127.0.0.1:${port}`,
    cdpWebSocket: `ws://127.0.0.1:${port}${wsPath}`,
    stop: async () => {
      terminate(child);
      if (!temporaryProfile) return;
      // A temporary profile holds the session's cookies and history; it goes once Chrome has let go of it.
      for (let i = 0; i < 25 && running(child) && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 200));
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // best effort: the OS temp cleanup takes it otherwise
      }
    },
  };
}

function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

// Stops Chrome and its helper processes - unless it has already exited. Node reaps the child and sets
// its exit status in one step, and a pid is not reused before it is reaped, so while the status is
// unset the pid is still ours; once it is set, the pid may already belong to an unrelated process.
export function terminate(child: ChildProcess): void {
  if (!running(child) || child.pid === undefined) return;
  try {
    // Started detached, Chrome leads its own process group on POSIX: the group takes its helpers too.
    if (process.platform === "win32") child.kill();
    else process.kill(-child.pid, "SIGTERM");
  } catch {
    // already gone
  }
}

const PROFILE_MARKER = ".ipvrent-profile";

// A kept profile directory is new, empty, or one this helper created before (it carries the marker).
// Anything else is refused, above all the person's everyday Chrome profile: with remote debugging on,
// every cookie and saved login in it would be readable over CDP by any program on this computer.
export function claimProfileDir(raw: string): string {
  const dir = path.resolve(raw);
  if (everydayProfileDirs().some((own) => within(dir, own))) {
    throw new ApiError(0, "bad_profile_dir", "profile_dir points into an everyday Chrome or Chromium profile. Pick a new directory.");
  }
  if (fs.existsSync(dir)) {
    if (!fs.statSync(dir).isDirectory()) throw new ApiError(0, "bad_profile_dir", "profile_dir is not a directory.");
    const entries = fs.readdirSync(dir);
    if (entries.length > 0 && !entries.includes(PROFILE_MARKER)) {
      throw new ApiError(0, "bad_profile_dir", "profile_dir is not empty and was not created by this tool. Pick a new or empty directory.");
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, PROFILE_MARKER), "Chrome profile created by the ipv.rent helper.\n");
  return dir;
}

function within(dir: string, root: string): boolean {
  // macOS and Windows file systems are case-insensitive by default.
  const fold = (s: string) => (process.platform === "linux" ? s : s.toLowerCase());
  const d = fold(dir);
  const r = fold(path.resolve(root));
  return d === r || d.startsWith(r + path.sep);
}

function everydayProfileDirs(): string[] {
  const home = os.homedir();
  if (process.platform === "darwin") {
    const base = path.join(home, "Library", "Application Support");
    return ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Dev", "Google/Chrome Canary", "Chromium"].map((d) => path.join(base, d));
  }
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    return [["Google", "Chrome"], ["Google", "Chrome Beta"], ["Google", "Chrome Dev"], ["Google", "Chrome SxS"], ["Chromium"]].map((d) =>
      path.join(base, ...d, "User Data"),
    );
  }
  const config = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  return [
    ...["google-chrome", "google-chrome-beta", "google-chrome-unstable", "chromium"].map((d) => path.join(config, d)),
    path.join(home, "snap", "chromium", "common", "chromium"),
  ];
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
