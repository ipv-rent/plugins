import { format, HTML_LANG, MESSAGES, sentences, type Lang } from "./i18n.js";

// Server-rendered pages: the sign-in window and the error page. No scripts, no external resources -
// the page asks for a credential, so the CSP allows nothing it does not need.

export const PAGE_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

// The page is in the reader's language, so a cache that kept one copy would hand it to everyone.
export function pageHeaders(lang: Lang): Record<string, string> {
  return { ...PAGE_HEADERS, "Content-Language": HTML_LANG[lang], Vary: "Accept-Language" };
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// Hosts the page can name. The name only describes where the browser goes next: a link someone else
// started (their own claude.ai account, say) returns to the same place, which is why the page always
// says to continue only for a connection the reader started.
const KNOWN: Record<string, string> = {
  "claude.ai": "Claude",
  "claude.com": "Claude",
  "chatgpt.com": "ChatGPT",
  "chat.openai.com": "ChatGPT",
  "vscode.dev": "VS Code",
  "insiders.vscode.dev": "VS Code",
};

export interface Destination {
  label: string;
  known: boolean;
}

export function describeRedirect(redirectUri: string, lang: Lang = "en"): Destination {
  const t = MESSAGES[lang];
  const u = new URL(redirectUri);
  if (u.protocol === "http:") return { label: t.destLocalhost, known: true };
  if (u.protocol === "https:") {
    const name = KNOWN[u.hostname];
    return { label: name ? `${name} (${u.hostname})` : u.hostname, known: Boolean(name) };
  }
  const scheme = u.protocol.slice(0, -1);
  if (scheme === "cursor") return { label: t.destCursor, known: true };
  if (scheme === "vscode" || scheme === "vscode-insiders") return { label: t.destVsCode, known: true };
  return { label: format(t.destScheme, { scheme }), known: false };
}

export interface LoginPageModel {
  tx: string;
  /** The name the client gave itself, already cleaned (clients.cleanName). */
  clientName: string | null;
  /** Host that published a metadata-document client; absent for a registered client. */
  clientHost?: string;
  destination: Destination;
  keysUrl: string;
  signupUrl: string;
  lang: Lang;
  error?: string;
}

// Fills {slots} in a translated sentence with markup. The sentence is escaped first, so the values
// must already be safe HTML.
function fill(template: string, html: Record<string, string>): string {
  return esc(template).replace(/\{(\w+)\}/g, (slot, name: string) => html[name] ?? slot);
}

export function loginPage(m: LoginPageModel): string {
  const t = MESSAGES[m.lang];
  const name = m.clientName ? `<strong>${esc(m.clientName)}</strong>` : null;
  const host = m.clientHost ? `<strong>${esc(m.clientHost)}</strong>` : null;
  const wants =
    name && host
      ? fill(t.appWantsFromNamed, { name, host })
      : name
        ? fill(t.appWantsNamed, { name })
        : host
          ? fill(t.appWantsFrom, { host })
          : esc(t.appWants);
  const warn = sentences(m.lang, esc(t.warn), m.destination.known ? "" : esc(t.unknownDest));
  const hint = sentences(
    m.lang,
    esc(t.keyHint),
    fill(t.scopeHint, { read: "<code>packages:read</code>", write: "<code>packages:write</code>" }),
  );
  const error = m.error ? `<p class="error" role="alert">${esc(m.error)}</p>` : "";
  return layout(
    m.lang,
    t.title,
    `<h1>${esc(t.title)}</h1>
<p>${wants}</p>
<p class="dest">${fill(t.returnTo, { dest: `<strong>${esc(m.destination.label)}</strong>` })}</p>
<p class="warn">${warn}</p>
${error}
<form method="post" action="/authorize" autocomplete="off">
  <input type="hidden" name="tx" value="${esc(m.tx)}">
  <label for="api_key">${esc(t.keyLabel)}</label>
  <input id="api_key" name="api_key" type="password" required spellcheck="false" placeholder="ipvr_..." autofocus>
  <p class="hint">${hint}</p>
  <div class="actions">
    <button type="submit" name="action" value="approve">${esc(t.connect)}</button>
    <button type="submit" name="action" value="deny" class="secondary" formnovalidate>${esc(t.cancel)}</button>
  </div>
</form>
<p class="links"><a href="${esc(m.keysUrl)}" target="_blank" rel="noopener">${esc(t.createKey)}</a> &middot; <a href="${esc(m.signupUrl)}" target="_blank" rel="noopener">${esc(t.signUp)}</a></p>
<p class="foot">${esc(t.foot)}</p>`,
  );
}

export function errorPage(lang: Lang, title: string, message: string): string {
  return layout(lang, title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>`);
}

export function homePage(lang: Lang, resource: string): string {
  const t = MESSAGES[lang];
  return layout(
    lang,
    t.homeTitle,
    `<h1>${esc(t.homeTitle)}</h1>
<p>${esc(t.homeText)}</p>
<p><code>${esc(resource)}</code></p>`,
  );
}

function layout(lang: Lang, title: string, body: string): string {
  return `<!doctype html>
<html lang="${HTML_LANG[lang]}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--fg:#14161a;--muted:#5d6470;--line:#d9dde3;--accent:#1f6feb;--warn:#8a5a00;--warnbg:#fff4d6;--err:#a4161a;--errbg:#fde8e8}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#171a21;--fg:#e8eaee;--muted:#9aa3af;--line:#2a2f39;--accent:#4c8dff;--warn:#f5c451;--warnbg:#2e2510;--err:#ff8a8a;--errbg:#2e1414}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}
main{background:var(--card);border:1px solid var(--line);border-radius:12px;max-width:440px;width:100%;padding:28px}
h1{font-size:20px;margin:0 0 12px}
p{margin:0 0 12px}
.dest{color:var(--muted)}
.warn{background:var(--warnbg);color:var(--warn);padding:8px 10px;border-radius:8px}
.error{background:var(--errbg);color:var(--err);padding:8px 10px;border-radius:8px}
label{display:block;font-weight:600;margin:16px 0 6px}
input[type=password]{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg);font:inherit}
input[type=password]:focus{outline:2px solid var(--accent);outline-offset:1px}
.hint{color:var(--muted);font-size:13px;margin-top:8px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em;word-break:break-all}
.actions{display:flex;gap:8px;margin:16px 0}
button{flex:1;padding:10px 12px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
button.secondary{background:transparent;color:var(--fg);border-color:var(--line)}
.links{font-size:14px}
a{color:var(--accent)}
.foot{color:var(--muted);font-size:13px;margin:0}
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}
