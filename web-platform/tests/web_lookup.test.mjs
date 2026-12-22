// Offline: web search and page reading for the assistant.
import test from "node:test";
import assert from "node:assert/strict";
import { htmlToText, publicWebUrl, webUrlsIn } from "../providers/external/web.js";
import { executeExternalTool } from "../functions/api/assistant/external-tools.js";
import { browsingNotice } from "../functions/api/assistant/index.js";
import { ZERO_COST_ENV } from "./helpers/zero-cost-env.mjs";

const PAGE = "https://docs.example.org/guide";
const read = (args, fetch, known = [PAGE]) => executeExternalTool("web.read", args, { fetch, knownUrls: new Set(known) });
const html = (body, init) => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" }, ...init });

test("only public https addresses are accepted", () => {
  for (const bad of ["http://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://[::1]/", "https://localhost/", "https://db.internal/",
    "https://router.local/", "https://user:pw@example.org/", "https://example.org:8443/", "ftp://example.org/", "file:///etc/passwd", "nonsense"]) {
    assert.equal(publicWebUrl(bad), null, bad);
  }
  assert.equal(publicWebUrl("http://example.org/a#part"), "https://example.org/a");
  const found = webUrlsIn("See https://example.org/a_(b), then (https://example.org/c).");
  assert.ok(found.includes("https://example.org/a_(b)") && found.includes("https://example.org/c"));
});

test("a page is read as text, in parts, with its links", async () => {
  const long = "Rarefaction keeps equal depth. ".repeat(600);
  const seen = [];
  const fetch = async (url, init) => { seen.push([url, init]); return html(`<html><head><title>Guide &amp; notes</title><script>steal()</script></head><body><nav>Menu</nav><h1>Depth</h1><p>${long}</p><a href="/next">Next page</a></body></html>`); };
  const first = await read({ url: PAGE }, fetch);
  assert.equal(first.ok, true, JSON.stringify(first.error));
  const page = first.output.external;
  assert.equal(page.title, "Guide & notes");
  assert.match(page.text, /^Depth\s+Rarefaction/);
  assert.doesNotMatch(page.text, /steal|Menu/);
  assert.deepEqual(page.links, [{ url: "https://docs.example.org/next", label: "Next page" }]);
  assert.equal(seen[0][1].redirect, "manual");
  assert.equal(seen[0][1].headers.Cookie, undefined);
  const second = await read({ url: PAGE, start: page.next_start }, fetch);
  assert.equal(second.output.external.start, page.end);
});

test("addresses nobody supplied, redirects inward and unreadable files are refused", async () => {
  let calls = 0;
  const invented = await read({ url: "https://evil.example/?data=secret" }, async () => { calls += 1; return html("x"); });
  assert.equal(invented.error.code, "url_not_supplied");
  assert.equal(calls, 0);
  const redirect = await read({ url: PAGE }, async () => { calls += 1; return new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/latest" } }); });
  assert.equal(redirect.error.code, "redirect_refused");
  assert.equal(calls, 1);
  const pdf = await read({ url: PAGE }, async () => new Response("%PDF", { headers: { "Content-Type": "application/pdf" } }));
  assert.equal(pdf.error.code, "unsupported_page");
  const gone = await read({ url: PAGE }, async () => html("", { status: 404 }));
  assert.match(gone.error.message, /HTTP 404; the page was not read/);
});

test("hostile markup is handled in one pass", () => {
  const started = Date.now();
  assert.equal(htmlToText("<div".repeat(200000), PAGE).text.length < 10, true);
  htmlToText("<svg>".repeat(100000), PAGE);
  htmlToText("<a href=x>".repeat(100000), PAGE);
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
});

test("search uses the connected provider, and says so when only Wikipedia answered", async () => {
  const env = { ...ZERO_COST_ENV, NINEROUTER_ENABLED: "true", NINEROUTER_BASE_URL: "https://router.test/v1", NINEROUTER_API_KEY: "k" };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const bodies = [];
  const connected = async (url, init) => {
    if (String(url).endsWith("/models/web")) return json({ data: [{ id: "tavily/search", kind: "webSearch" }, { id: "x/fetch", kind: "webFetch" }] });
    bodies.push([String(url), JSON.parse(init.body)]);
    return json({ results: [{ title: "QIIME 2", url: "https://qiime2.org/", snippet: "s" }, { title: "bad", url: "javascript:1" }] });
  };
  const found = await executeExternalTool("web.search", { query: "QIIME 2 release" }, { env, fetch: connected });
  assert.deepEqual(bodies, [["https://router.test/v1/search", { model: "tavily", query: "QIIME 2 release", max_results: 6 }]]);
  assert.deepEqual(found.output.external.results.map((item) => item.url), ["https://qiime2.org/"]);
  const fallback = async (url) => (String(url).includes("wikipedia.org") ? json({ query: { search: [{ title: "16S ribosomal RNA", snippet: "<b>16S</b> rRNA" }] } }) : json({}, 404));
  const wiki = await executeExternalTool("web.search", { query: "16S rRNA" }, { env, fetch: fallback });
  assert.equal(wiki.output.external.scope, "Wikipedia only");
  assert.equal(wiki.output.external.results[0].url, "https://en.wikipedia.org/wiki/16S_ribosomal_RNA");
  assert.equal(wiki.result_card.title, "Wikipedia search");
});

test("the notice disappears once the page was really read", () => {
  const ask = "Open https://docs.example.org/guide and summarise it";
  assert.match(browsingNotice(ask, []), /did not open/);
  assert.match(browsingNotice(ask, [{ tool_name: "web.read", status: "error" }]), /did not open/);
  assert.equal(browsingNotice(ask, [{ tool_name: "web.read", status: "ok" }]), "");
});
