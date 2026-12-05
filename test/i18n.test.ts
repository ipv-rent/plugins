import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { HTML_LANG, LANGS, MESSAGES, pickLang, type Messages } from "../src/http/i18n.js";
import { authorizePage, extractTx, pkce, register, startHosted, submitLogin, type Hosted } from "./helpers/hosted.js";
import { startMockUpstream, UNKNOWN_KEY, type MockUpstream } from "./helpers/mock-upstream.js";

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const KEYS = Object.keys(MESSAGES.en) as (keyof Messages)[];

describe("page language", () => {
  it("picks the best language the pages have", () => {
    const cases: [string | undefined, string][] = [
      [undefined, "en"],
      ["", "en"],
      ["*", "en"],
      ["ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7", "ru"],
      ["de-DE,de;q=0.9,fr;q=0.8,en;q=0.7", "fr"],
      ["de-DE,de;q=0.9", "en"],
      ["en;q=0.5, uk", "uk"],
      ["ja;q=0.5, ko;q=0.5", "ja"],
      ["in-ID", "id"],
      ["zh-TW,zh;q=0.9", "zh"],
      ["pt-PT", "pt"],
      ["fr;q=0, es;q=0.1", "es"],
      ["ru;q=abc, tr;q=0.2", "tr"],
      ["ko;q=2", "en"],
      [`${"x-y,".repeat(300)}vi`, "en"],
    ];
    for (const [header, want] of cases) assert.equal(pickLang(header), want, String(header));
    assert.equal(pickLang(["de", "vi;q=0.4"]), "vi");
  });

  it("has every sentence in every language, with the slots and names English has", () => {
    const slots = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    const names = ["ipv.rent", "ipvr_", "localhost", "Grok Build", "VS Code", "ChatGPT", "Claude Code", "MCP"];
    for (const lang of LANGS) {
      assert.ok(HTML_LANG[lang].startsWith(lang), lang);
      for (const key of KEYS) {
        const text = MESSAGES[lang][key];
        const source = MESSAGES.en[key];
        assert.ok(text.trim() !== "", `${lang}.${key} is empty`);
        assert.deepEqual(slots(text), slots(source), `${lang}.${key} slots`);
        for (const n of names) if (source.includes(n)) assert.ok(text.includes(n), `${lang}.${key} lost ${n}`);
        if (lang !== "en") assert.notEqual(text, source, `${lang}.${key} is untranslated`);
      }
    }
  });

  it("keeps the typography plain and every language in its own script", () => {
    for (const lang of LANGS) {
      for (const key of KEYS) {
        const text = MESSAGES[lang][key];
        assert.ok(!/[–—]/.test(text), `${lang}.${key} has a long dash`);
        if (lang !== "ru" && lang !== "uk") assert.ok(!/[Ѐ-ӿ]/.test(text), `${lang}.${key} has Cyrillic`);
      }
    }
  });
});

describe("localized pages", () => {
  let up: MockUpstream;
  let h: Hosted;

  before(async () => {
    up = await startMockUpstream();
    h = await startHosted(up.url);
  });
  after(async () => {
    await h.close();
    await up.close();
  });

  async function clientId(name?: string): Promise<string> {
    const body = { redirect_uris: [CLAUDE], token_endpoint_auth_method: "none", ...(name ? { client_name: name } : {}) };
    return ((await (await register(h.base, body)).json()) as { client_id: string }).client_id;
  }

  async function open(id: string, acceptLanguage: string, params: Record<string, string> = {}): Promise<Response> {
    const query = { response_type: "code", client_id: id, code_challenge: pkce().challenge, code_challenge_method: "S256", ...params };
    return authorizePage(h.base, query, { "Accept-Language": acceptLanguage });
  }

  it("renders the sign-in page in the browser's language", async () => {
    const res = await open(await clientId("Claude"), "ru-RU,ru;q=0.9,en;q=0.8");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-language"), "ru");
    assert.match(res.headers.get("vary") ?? "", /Accept-Language/);
    const html = await res.text();
    assert.match(html, /<html lang="ru">/);
    assert.ok(html.includes("Приложение, которое называет себя <strong>Claude</strong>, запрашивает доступ"));
    assert.ok(html.includes("Куда вы вернётесь после подключения: <strong>Claude (claude.ai)</strong>"));
    assert.ok(html.includes(">Подключить</button>"));
    assert.ok(html.includes("<code>packages:read</code>"));
    assert.ok(!html.includes("Continue only if"));
  });

  it("declares the regional tag of the Portuguese and Chinese texts", async () => {
    const id = await clientId("Claude");
    for (const [header, tag] of [["pt-PT", "pt-BR"], ["zh-TW", "zh-CN"]] as const) {
      const res = await open(id, header);
      assert.equal(res.headers.get("content-language"), tag);
      assert.match(await res.text(), new RegExp(`<html lang="${tag}">`));
    }
  });

  it("answers in English when the browser asks for nothing the pages have", async () => {
    const res = await open(await clientId("Claude"), "de-DE,de;q=0.9");
    assert.equal(res.headers.get("content-language"), "en");
    assert.match(await res.text(), /class="warn">Continue only if/);
  });

  it("shows a refused key in the language of whoever submits the form", async () => {
    const page = await open(await clientId(), "ja");
    const refused = await submitLogin(h.base, extractTx(await page.text()), UNKNOWN_KEY, "approve", { "Accept-Language": "ja" });
    assert.equal(refused.status, 400);
    const html = await refused.text();
    assert.match(html, /<html lang="ja">/);
    assert.ok(html.includes(MESSAGES.ja.errKeyRejected));
  });

  it("explains a broken request in the reader's language and names the defect in English", async () => {
    const res = await open(await clientId(), "uk", { response_type: "token" });
    assert.equal(res.status, 400);
    const html = await res.text();
    assert.ok(html.includes(`${MESSAGES.uk.badRequest.replace("{detail}", "response_type is not code")} ${MESSAGES.uk.startAgain}`));
  });

  it("tells the reader to add the connection again when the app is unknown", async () => {
    const res = await open("ipvc_unknown", "ko");
    assert.equal(res.status, 400);
    assert.ok((await res.text()).includes(MESSAGES.ko.unknownClient));
  });

  it("serves the home page in the browser's language", async () => {
    const res = await fetch(`${h.base}/`, { headers: { "Accept-Language": "vi" } });
    assert.equal(res.headers.get("content-language"), "vi");
    assert.ok((await res.text()).includes(MESSAGES.vi.homeTitle));
  });
});
