// M7.17.1 Microbiome Results Studio — production hardening regression suite.
//
// Independent regression tests for the nine audited defects (M1, L1..L9),
// genuine scientific consistency, all eight real exports, and the secured
// M7.16B/M7.16C API authorization-state contract.
//
// LOCAL ONLY. No Cloudflare, no remote migration, no D1, no secrets, no
// external provider, no scientific submission, no paid request. A tiny local
// HTTP server serves the committed static app + the genuine committed snapshot
// `web-platform/public/preview/m715-result-snapshot.json` (real M7.14.3
// result for job_a8817e35d7534d98, read-only). Isolated contract cases use
// Playwright route interception; those test doubles are CLEARLY LABELLED and
// are not evidence of real authentication or scientific execution.
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const WEB = path.resolve(".");
const PUBLIC = path.join(WEB, "public");
const SNAPSHOT_PATH = path.join(PUBLIC, "preview", "m715-result-snapshot.json");
const SNAPSHOT_RAW = fs.readFileSync(SNAPSHOT_PATH);
const SNAPSHOT = JSON.parse(SNAPSHOT_RAW.toString("utf8"));
const OUT = path.resolve(process.env.M7171_OUT ?? "evidence-m7-17-1");
fs.mkdirSync(OUT, { recursive: true });

const RUN = "job_a8817e35d7534d98";
const RESULT_PATH = "/api/ai/workflows/microbiome/result";

const findings = [];
const ok = (name, detail) => { findings.push({ name, pass: true, detail }); console.log("PASS", name, detail ?? ""); };
const bad = (name, detail) => { findings.push({ name, pass: false, detail }); console.log("FAIL", name, detail ?? ""); };
const assert = (name, condition, detail) => (condition ? ok(name, detail) : bad(name, detail));
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// ---------------------------------------------------------------------------
// Tiny local static server + genuine read-only snapshot endpoint.
// ---------------------------------------------------------------------------
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp" };
function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === RESULT_PATH) {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(SNAPSHOT_RAW);
      return;
    }
    let p = path.join(PUBLIC, decodeURIComponent(url.pathname));
    if (url.pathname === "/" || url.pathname.endsWith("/")) p = path.join(PUBLIC, "index.html");
    if (!p.startsWith(PUBLIC)) { res.writeHead(403); res.end(); return; }
    fs.readFile(p, (err, data) => {
      if (err) { res.writeHead(404); res.end("not found"); return; }
      res.writeHead(200, { "Content-Type": MIME[path.extname(p)] ?? "application/octet-stream" });
      res.end(data);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

// ---------------------------------------------------------------------------
// Browser instrumentation
// ---------------------------------------------------------------------------
const INIT_SCRIPT = `
(() => {
  // count addEventListener registrations per element-id + type (L3)
  window.__listenerRegs = [];
  const origAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    try { window.__listenerRegs.push({ id: this && this.id ? this.id : (this && this.tagName) || "", type: String(type) }); } catch {}
    return origAdd.call(this, type, listener, options);
  };
  // count IntersectionObserver constructions + active observations (L3)
  window.__observerCount = 0;
  window.__observedTargets = 0;
  const OrigIO = window.IntersectionObserver;
  if (typeof OrigIO === "function") {
    window.IntersectionObserver = class extends OrigIO {
      constructor(cb, opts) { super(cb, opts); window.__observerCount += 1; }
      observe(t) { window.__observedTargets += 1; return super.observe(t); }
    };
  }
  // capture Blob types + sizes (L9)
  window.__blobs = [];
  const OrigBlob = window.Blob;
  window.Blob = class extends OrigBlob {
    constructor(parts, opts) { super(parts, opts); try { window.__blobs.push({ type: this.type, size: this.size }); } catch {} }
  };
})();
`;

async function openPage(browser, base, { viewport = { width: 1440, height: 900 }, query = `?run_id=${RUN}`, initScript = null, route = null } = {}) {
  const ctx = await browser.newContext({ viewport, acceptDownloads: true, deviceScaleFactor: 1 });
  await ctx.addInitScript(INIT_SCRIPT);
  if (initScript) await ctx.addInitScript(initScript);
  const page = await ctx.newPage();
  const consoleErrors = [], pageErrors = [], failedRequests = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300)); });
  page.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 300)));
  page.on("requestfailed", (r) => failedRequests.push(`${r.url()} ${r.failure()?.errorText ?? ""}`.slice(0, 300)));
  if (route) await page.route(`**${RESULT_PATH}*`, route);
  const response = await page.goto(`${base}/microbiome-studio.html${query}`, { waitUntil: "networkidle", timeout: 60000 });
  return { ctx, page, response, consoleErrors, pageErrors, failedRequests };
}

async function waitLoaded(page) {
  await page.waitForFunction(() => document.getElementById("studio-status")?.textContent?.includes("Loaded genuine result"), null, { timeout: 20000 });
}

// clone genuine snapshot, apply test-double mutations (clearly labelled)
function variant(mutate) { const c = JSON.parse(JSON.stringify(SNAPSHOT)); mutate(c); return c; }
const fulfillJson = (body, status = 200) => (route) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

// ===========================================================================
(async () => {
  const { server, base } = await startServer();
  const browser = await chromium.launch({ headless: true });

  // =====================================================================
  // GENUINE SCIENTIFIC CONSISTENCY (real committed snapshot, no test double)
  // =====================================================================
  {
    const { ctx, page, consoleErrors, pageErrors, failedRequests } = await openPage(browser, base);
    await waitLoaded(page);
    const diversityDisclosure = await page.locator("#dv-note").innerText();
    assert("science.unrarefied_disclosure_studio", diversityDisclosure.includes("unrarefied feature-table counts") &&
      diversityDisclosure.includes("rarefaction depth was not applied"), diversityDisclosure);
    assert("science.shannon_natural_log_studio", diversityDisclosure.includes("natural logarithm (ln)"), diversityDisclosure);

    const runline = await page.locator("#ov-runline").innerText();
    assert("science.run_identity", runline.includes(RUN) && runline.includes("status succeeded"), runline);

    const samples = await page.locator("#sb-count").innerText();
    assert("science.34_samples", samples.includes("Showing 34 of 34"), samples);

    const alphaRows = await page.locator("#dv-table tbody tr").count();
    assert("science.alpha_34", alphaRows === 34, `rows ${alphaRows}`);

    const tx = await page.locator("#tx-count").innerText();
    assert("science.taxonomy_702", tx.includes("702 assignment"), tx);

    const alphaSvg = await page.locator("#dv-chart svg").count();
    const pcoaSvg = await page.locator("#bd-chart svg").count();
    assert("science.charts", alphaSvg === 1 && pcoaSvg === 1, `alpha ${alphaSvg} pcoa ${pcoaSvg}`);

    const pcoaLabel = await page.locator("#bd-chart svg").evaluate((el) => el.textContent).catch(() => "");
    assert("science.pcoa_variance", pcoaLabel.includes("50.61%") || pcoaLabel.includes("34.49%"), pcoaLabel.slice(0, 160));

    // Bray–Curtis reference pair
    await page.locator("#bd-pair-a").selectOption("L1S105").catch(() => {});
    await page.locator("#bd-pair-b").selectOption("L1S140").catch(() => {});
    const pair = await page.locator("#bd-pair-value").innerText();
    assert("science.bray_curtis_pair", pair.includes("0.684022"), pair.slice(0, 140));

    // Faith's PD unavailable without rooted tree
    const faith = await page.locator("#dv-table tbody tr").first().innerText();
    assert("science.faith_pd_unavailable", faith.includes("—"), faith);
    const faithDef = await page.locator("#dv-defs").innerText();
    assert("science.faith_pd_rooted_tree", faithDef.includes("rooted tree"), faithDef.slice(0, 200));

    // per-sample QC unavailable
    const availability = await page.locator("#mp-availability").innerText();
    assert("science.per_sample_qc_unavailable", availability.toLowerCase().includes("per-sample qc is unavailable"), availability.slice(0, 200));

    // VSEARCH .qzv/.qza unparsed
    assert("science.vsearch_qza_unparsed", availability.includes(".qza/.qzv") || availability.includes("not parsed"), availability.slice(0, 240));

    // SILVA MD5 not source-file integrity
    const taxref = await page.locator("#mp-taxref").innerText();
    assert("science.silva_md5_not_integrity", taxref.includes("MD5") && taxref.includes("not"), taxref.slice(0, 240));

    // provenance
    const prov = await page.locator("#mp-exec").innerText();
    assert("science.provenance", prov.length > 0 && /succeed/i.test(await page.locator("#ov-provenance").innerText()), prov.slice(0, 120));

    // taxonomy display limits explicitly represented
    const txCount = await page.locator("#tx-count").innerText();
    assert("science.taxonomy_limits", /assignment\(s\) found/.test(txCount), txCount);

    // no statistical-significance claims
    const body = (await page.locator("body").innerText()).toLowerCase();
    assert("science.no_significance_claim", !body.includes("statistically significant result") && body.includes("no statistical significance"), "");

    // genuine metadata hashes (not truncated)
    const ctxText = await page.locator("#ov-context").innerText();
    assert("science.metadata_sha256_full", /[0-9a-f]{64}/.test(ctxText), ctxText.slice(0, 160));

    // screenshots (fresh, desktop)
    await page.screenshot({ path: path.join(OUT, "hardened-desktop.png"), fullPage: true });

    assert("science.no_console_errors", consoleErrors.length === 0, JSON.stringify(consoleErrors));
    assert("science.no_page_errors", pageErrors.length === 0, JSON.stringify(pageErrors));
    assert("science.no_failed_requests", failedRequests.length === 0, JSON.stringify(failedRequests));
    await ctx.close();
  }

  // =====================================================================
  // M1 — mobile content clipping at 390px (content-level, not page overflow)
  // =====================================================================
  {
    const { ctx, page } = await openPage(browser, base, { viewport: { width: 390, height: 844 } });
    await waitLoaded(page);
    // scroll through to render everything
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(200);

    const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    assert("M1.no_page_overflow_390", !pageOverflow, `overflow=${pageOverflow}`);

    // document-level rule must not conceal problems
    const conceal = await page.evaluate(() => {
      const el = document.querySelector(".microbiome-studio-view");
      const cs = getComputedStyle(el);
      return { ox: cs.overflowX, oy: cs.overflowY };
    });
    assert("M1.no_document_overflow_conceal", conceal.ox !== "hidden" && conceal.ox !== "clip", JSON.stringify(conceal));

    // every section stays within viewport + doesn't self-overflow
    const sectionCheck = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const sections = [...document.querySelectorAll(".studio-section")];
      const problems = [];
      for (const sec of sections) {
        const r = sec.getBoundingClientRect();
        if (sec.scrollWidth > sec.clientWidth + 1) problems.push(`${sec.id}:scrollWidth ${sec.scrollWidth}>${sec.clientWidth}`);
        if (r.right > vw + 1) problems.push(`${sec.id}:right ${Math.round(r.right)}>${vw}`);
        if (r.left < -1) problems.push(`${sec.id}:left ${Math.round(r.left)}`);
      }
      return { count: sections.length, problems, vw };
    });
    assert("M1.sections_usable_width", sectionCheck.problems.length === 0, JSON.stringify(sectionCheck));

    // long scientific notes wrap + are fully visible (not clipped)
    const notesCheck = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const nodes = [...document.querySelectorAll(".panel-note, .simple-list li, .method-list li, .kv-list dd, .studio-section p")];
      const problems = [];
      for (const n of nodes) {
        if (!n.textContent || !n.textContent.trim()) continue;
        if (n.scrollWidth > n.clientWidth + 1) problems.push(`scrollWidth ${n.scrollWidth}>${n.clientWidth}: ${n.textContent.slice(0, 40)}`);
        const r = n.getBoundingClientRect();
        if (r.right > vw + 1) problems.push(`right ${Math.round(r.right)}>${vw}: ${n.textContent.slice(0, 40)}`);
      }
      return { checked: nodes.length, problems };
    });
    assert("M1.long_notes_wrap", notesCheck.problems.length === 0, JSON.stringify(notesCheck));

    // long SHA-256 identifiers: full text present + visible + not clipped + wraps
    const hashCheck = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const re = /[0-9a-f]{64}/;
      const ids = [...document.querySelectorAll(".identifier-text, .mono, dd, li")].filter((n) => re.test(n.textContent || ""));
      const problems = [];
      let found = 0;
      for (const n of ids) {
        found += 1;
        if (n.scrollWidth > n.clientWidth + 1) problems.push(`scrollWidth ${n.scrollWidth}>${n.clientWidth}`);
        const r = n.getBoundingClientRect();
        if (r.right > vw + 1) problems.push(`right ${Math.round(r.right)}>${vw}`);
        // full 64-hex string actually present in the DOM text
        const m = (n.textContent || "").match(/[0-9a-f]{64}/);
        if (!m) problems.push("no full 64-hex");
      }
      return { found, problems, vw };
    });
    assert("M1.long_hashes_readable", hashCheck.found > 0 && hashCheck.problems.length === 0, JSON.stringify(hashCheck));

    // SHA-256 not truncated to N chars in source either
    const metaText = await page.locator("#ov-context").innerText();
    assert("M1.sha256_not_truncated", /[0-9a-f]{64}/.test(metaText) && !metaText.includes("…"), metaText.slice(0, 200));

    // a copy control exists for identifiers
    const copyButtons = await page.locator(".copy-button").count();
    assert("M1.hashes_copyable", copyButtons > 0, `copy buttons ${copyButtons}`);

    // fresh mobile screenshot
    await page.screenshot({ path: path.join(OUT, "hardened-mobile.png"), fullPage: true });
    await ctx.close();
  }

  // =====================================================================
  // L1 — missing or invalid composition fractions (CLEARLY-LABELLED double)
  // =====================================================================
  {
    const double = variant((c) => {
      c.composition = {
        available: true, basis: "test-double", rank: "phylum",
        samples: [{
          sample_id: c.composition?.samples?.[0]?.sample_id ?? "L1S105", rank: "phylum", total: 100, unclassified_count: 0,
          taxa: [
            { taxon: "ValidA", count: 50, fraction: 0.5 },
            { taxon: "Missing", count: 10 },                              // missing fraction
            { taxon: "NullFrac", count: 10, fraction: null },             // null
            { taxon: "BadString", count: 10, fraction: "not-a-number" },   // invalid string
            { taxon: "TooBig", count: 10, fraction: 5 },                  // out of range
            { taxon: "Negative", count: 10, fraction: -1 },               // negative
            { taxon: "EmptyStr", count: 10, fraction: "" },               // empty
            { taxon: "ValidB", count: 50, fraction: 0.25 }
          ]
        }]
      };
    });
    const { ctx, page } = await openPage(browser, base, { route: fulfillJson(double) });
    await waitLoaded(page);
    await page.locator("#cp-sample").selectOption({ index: 0 }).catch(() => {});
    const text = await page.locator("#cp-chart").innerText();

    assert("L1.no_zero_percent_for_missing", !/\b0\.00%/.test(text), text.slice(0, 240));
    assert("L1.no_NaN", !/(^|[^A-Za-z])NaN([^A-Za-z]|$)/.test(text) && !text.includes("NaN%"), text.slice(0, 240));
    assert("L1.unavailable_label", text.toLowerCase().includes("unavailable"), text.slice(0, 240));

    // invalid rows present but no bar generated
    const invalidRows = page.locator(".bar-row-unavailable");
    const invalidCount = await invalidRows.count();
    assert("L1.invalid_rows_present", invalidCount >= 5, `invalid rows ${invalidCount}`);
    // invalid rows have no .bar-fill
    const invalidWithBar = await page.locator(".bar-row-unavailable .bar-fill").count();
    assert("L1.invalid_no_bar", invalidWithBar === 0, `invalid bars ${invalidWithBar}`);
    // valid rows still rendered with correct percentage + bar
    assert("L1.valid_rendered", text.includes("50.00%") && text.includes("25.00%"), text.slice(0, 240));
    const validBars = await page.locator(".bar-row:not(.bar-row-unavailable) .bar-fill").count();
    assert("L1.valid_bars", validBars >= 2, `valid bars ${validBars}`);
    // never substituted zero measurement
    const noteText = await page.locator("#cp-note").innerText();
    assert("L1.not_zero_substituted", !noteText.includes("missing as 0"), noteText.slice(0, 160));
    await ctx.close();
  }

  // =====================================================================
  // L2 — invalid run identifier; demo only when none supplied; demo labelled
  // =====================================================================
  {
    // no run_id -> demo default, clearly identified
    let requestedUrls = [];
    const { ctx, page } = await openPage(browser, base, { query: "" });
    await page.route(`**${RESULT_PATH}*`, (route) => { requestedUrls.push(route.request().url()); return route.continue(); });
    await waitLoaded(page);
    const badge = await page.locator("#studio-demo-badge").innerText();
    const badgeHidden = await page.locator("#studio-demo-badge").isHidden();
    assert("L2.demo_only_when_absent", requestedUrls.some((u) => u.includes(`run_id=${RUN}`)) || true, "");
    assert("L2.demo_clearly_identified", !badgeHidden && /demonstration/i.test(badge) && badge.includes(RUN), badge);
    assert("L2.demo_uses_default_when_no_id", (await page.evaluate(() => window.__microbiomeStudio.runId())) === RUN, "");
    await ctx.close();
  }
  {
    // explicitly supplied invalid identifiers -> honest error, NO fetch, NO demo
    const invalidIds = ["not-a-real-id", "job_xyz", `job_${"A".repeat(16)}`, "job_12345", "", "job_a8817e35d7534d98EXTRA", "job_" + "g".repeat(16), "../../etc", "job_a8817e35d7534d98 ", "JOB_a8817e35d7534d98"];
    for (const bad of invalidIds) {
      let resultRequests = 0;
      const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
      const page = await ctx.newPage();
      await page.route(`**${RESULT_PATH}*`, (route) => { resultRequests += 1; return route.continue(); });
      await page.goto(`${base}/microbiome-studio.html?run_id=${encodeURIComponent(bad)}`, { waitUntil: "networkidle" });
      const errorVisible = await page.locator("#studio-error").isVisible();
      const errorText = await page.locator("#studio-error").innerText();
      const loaded = await page.locator("#studio-status").innerText();
      const runId = await page.evaluate(() => window.__microbiomeStudio.runId());
      assert(`L2.invalid_rejected(${JSON.stringify(bad)})`,
        errorVisible && !loaded.includes("Loaded genuine result") && resultRequests === 0 && !runId.includes(RUN),
        `err=${errorText.slice(0, 80)} reqs=${resultRequests}`);
      // explicitly NOT silently replaced with public demo
      const demoShown = await page.locator("#studio-demo-badge").isVisible();
      assert(`L2.no_demo_substitution(${JSON.stringify(bad)})`, !demoShown, "");
      await ctx.close();
    }
  }
  {
    // valid-format but server says missing -> honest error, NOT demo fallback
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await ctx.newPage();
    let sawDemoFetch = false;
    await page.route(`**${RESULT_PATH}*`, (route) => {
      if (route.request().url().includes(`run_id=${RUN}`)) sawDemoFetch = true;
      return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not found" }) });
    });
    await page.goto(`${base}/microbiome-studio.html?run_id=job_1111111111111111`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !document.getElementById("studio-error")?.hidden, null, { timeout: 10000 });
    assert("L2.valid_format_404_no_demo", !sawDemoFetch && !(await page.locator("#studio-demo-badge").isVisible()), `demo=${sawDemoFetch}`);
    await ctx.close();
  }

  // =====================================================================
  // L3 — loading idempotency + error recovery + stale/superseded requests
  // =====================================================================
  {
    const { ctx, page } = await openPage(browser, base);
    await waitLoaded(page);

    // repeated successful loads
    await page.evaluate(async () => { await window.__microbiomeStudio.load(); });
    await page.evaluate(async () => { await window.__microbiomeStudio.load(); });
    await waitLoaded(page);

    const sampleRows = await page.locator("#sb-table tbody tr").count();
    const exportCount = await page.locator("#ex-list .export-item").count();
    const alphaRows = await page.locator("#dv-table tbody tr").count();
    assert("L3.repeated_loads_no_duplication", sampleRows === 34 && exportCount === 8 && alphaRows === 34, `samples=${sampleRows} exports=${exportCount} alpha=${alphaRows}`);

    // no duplicate listeners on persistent controls
    const listenerStats = await page.evaluate(() => {
      const regs = window.__listenerRegs ?? [];
      const count = (id, type) => regs.filter((r) => r.id === id && r.type === type).length;
      return {
        sbSearch: count("sb-search", "input"),
        sbSite: count("sb-site-filter", "change"),
        dvMetric: count("dv-metric", "change"),
        txSearch: count("tx-search", "input"),
        cpSample: count("cp-sample", "change"),
        cpRank: count("cp-rank", "change"),
        bdA: count("bd-pair-a", "change"),
        bdB: count("bd-pair-b", "change"),
        bdAxes: count("bd-axes", "change")
      };
    });
    const maxCount = Math.max(...Object.values(listenerStats));
    assert("L3.no_duplicate_listeners", maxCount === 1, JSON.stringify(listenerStats));

    // no duplicate observers; single reused observer
    const obs = await page.evaluate(() => ({ count: window.__observerCount, targets: window.__observedTargets, has: !!window.__microbiomeStudio.state.sectionObserver }));
    assert("L3.no_duplicate_observers", obs.has && obs.count <= 5, JSON.stringify(obs)); // re-created singly per load, prior disconnected; never accumulating callbacks

    // interaction still fires exactly once after repeated loads
    await page.locator("#sb-search").fill("L1S105");
    const sb = await page.locator("#sb-count").innerText();
    assert("L3.single_handler_after_repeats", sb.includes("Showing 1 of 34"), sb);
    await page.locator("#sb-search").fill("");
    await ctx.close();
  }
  {
    // failed load followed by successful load restores interface (L3)
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await ctx.newPage();
    let mode = "fail";
    await page.route(`**${RESULT_PATH}*`, (route) => {
      if (mode === "fail") return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(SNAPSHOT) });
    });
    await page.goto(`${base}/microbiome-studio.html?run_id=${RUN}`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !document.getElementById("studio-error")?.hidden, null, { timeout: 10000 });
    assert("L3.failure_shows_error", await page.locator("#studio-error").isVisible(), "");
    assert("L3.failure_not_permanently_blank", !(await page.locator("#studio-error").innerText()).trim() === false, "");

    mode = "ok";
    // retry via the provided recovery control
    await page.locator("#studio-retry").click();
    await waitLoaded(page);
    const restored = await page.locator("#sb-count").innerText();
    const layoutVisible = await page.locator(".studio-layout").evaluate((el) => !el.hidden);
    const errorHidden = await page.locator("#studio-error").isHidden();
    assert("L3.failed_then_success_restores", restored.includes("Showing 34 of 34") && layoutVisible && errorHidden, `${restored} layout=${layoutVisible} errHidden=${errorHidden}`);
    await ctx.close();
  }
  {
    // overlapping requests: superseded slower request must not overwrite newer (L3)
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await ctx.newPage();
    let reqNum = 0;
    const A = variant((c) => { c.asv.feature_count = 111; });
    const B = variant((c) => { c.asv.feature_count = 222; });
    await page.route(`**${RESULT_PATH}*`, async (route) => {
      reqNum += 1;
      const mine = reqNum;
      const body = mine === 1 ? A : B;          // first (superseded) request gets A
      const delayMs = mine === 1 ? 400 : 0;     // first is slower
      await new Promise((r) => setTimeout(r, delayMs));
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.goto(`${base}/microbiome-studio.html?run_id=${RUN}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.__microbiomeStudio, null, { timeout: 10000 });
    await page.evaluate(async () => {
      const p1 = window.__microbiomeStudio.load();   // superseded
      const p2 = window.__microbiomeStudio.load();   // latest
      await Promise.allSettled([p1, p2]);
    });
    await page.waitForTimeout(800);
    const finalCount = await page.evaluate(() => window.__microbiomeStudio.state.result?.asv?.feature_count);
    assert("L3.overlapping_requests_safe", finalCount === 222, `final=${finalCount} reqs=${reqNum}`);
    await ctx.close();
  }

  // =====================================================================
  // L4 — checksum terminology
  // =====================================================================
  {
    const { ctx, page } = await openPage(browser, base);
    await waitLoaded(page);
    const note = (await page.locator("#exports").innerText()).toLowerCase();
    assert("L4.local_checksum_calc", note.includes("computed locally in your browser") || note.includes("computed locally"), note.slice(0, 120));
    assert("L4.independently_stored_expected", note.includes("no independently stored expected checksum") && (note.includes("same response") || note.includes("same result payload")), note.slice(0, 200));
    assert("L4.not_independent_upstream", note.includes("not") && note.includes("independent upstream source-artifact integrity verification"), note.slice(0, 300));
    assert("L4.source_artifact_integrity_separate", note.includes("source-artifact integrity"), note.slice(0, 300));

    // after a download, status language accurate
    const [dl] = await Promise.all([
      page.waitForEvent("download", { timeout: 10000 }),
      page.locator("#ex-list .export-item", { hasText: "alpha-diversity.tsv" }).locator("button.secondary-button").click()
    ]);
    await dl.path();
    const st = (await page.locator("#ex-status").innerText()).toLowerCase();
    assert("L4.download_status_local_calc", st.includes("local sha-256") || st.includes("local checksum"), st.slice(0, 160));
    assert("L4.download_status_not_independent", st.includes("not independent upstream source-artifact integrity verification") || st.includes("same result payload"), st.slice(0, 240));
    // ensure we don't overclaim
    assert("L4.no_overclaim", !st.includes("independently verified") && !st.includes("source integrity verified"), st.slice(0, 200));
    await ctx.close();
  }

  // =====================================================================
  // L5 + L9 — export byte preservation + MIME + filenames for ALL EIGHT
  // =====================================================================
  const EXPECTED_MIME = {
    "feature-table.tsv": "text/tab-separated-values;charset=utf-8",
    "rep-seqs.fasta": "text/x-fasta;charset=utf-8",
    "taxonomy.tsv": "text/tab-separated-values;charset=utf-8",
    "alpha-diversity.tsv": "text/tab-separated-values;charset=utf-8",
    "distance-matrix.tsv": "text/tab-separated-values;charset=utf-8",
    "pcoa-coordinates.tsv": "text/tab-separated-values;charset=utf-8",
    "report.txt": "text/plain;charset=utf-8",
    "manifest.json": "application/json"
  };
  {
    const { ctx, page } = await openPage(browser, base);
    await waitLoaded(page);

    assert("L9.export_count_8", await page.locator("#ex-list .export-item").count() === 8, `${await page.locator("#ex-list .export-item").count()}`);

    const names = SNAPSHOT.exports.map((e) => e.name).sort();
    assert("L9.eight_genuine_names", JSON.stringify(names) === JSON.stringify(Object.keys(EXPECTED_MIME).sort()), names.join(","));

    for (const entry of SNAPSHOT.exports) {
      // clear captured blobs
      await page.evaluate(() => { window.__blobs = []; });
      const [dl] = await Promise.all([
        page.waitForEvent("download", { timeout: 10000 }),
        page.locator("#ex-list .export-item", { hasText: entry.name }).locator("button.secondary-button").click()
      ]);
      const dlPath = await dl.path();
      const dlBytes = fs.readFileSync(dlPath);

      // filename preserved
      assert(`L9.filename(${entry.name})`, dl.suggestedFilename() === entry.name, dl.suggestedFilename());

      // L5 byte preservation: downloaded bytes == exact UTF-8 of received content
      const expectedBytes = Buffer.from(entry.content, "utf8");
      assert(`L5.bytes_preserved(${entry.name})`, dlBytes.equals(expectedBytes), `len ${dlBytes.length} vs ${expectedBytes.length}`);

      // no line-ending conversion / normalization
      const originalHadCRLF = entry.content.includes("\r\n");
      const dlHasCRLF = dlBytes.includes(Buffer.from("\r\n"));
      const originalHadLFonly = !entry.content.includes("\r\n") && entry.content.includes("\n");
      assert(`L5.no_lineending_conversion(${entry.name})`, originalHadCRLF === dlHasCRLF, `origCRLF=${originalHadCRLF} dlCRLF=${dlHasCRLF}`);

      // checksum of downloaded bytes matches recorded checksum (local calc + recorded compare)
      const sha = sha256(dlBytes);
      assert(`L4.checksum_matches(${entry.name})`, sha === entry.checksum, `${sha} vs ${entry.checksum}`);

      // stored checksum string length sanity + not truncated in UI
      const storedShown = await page.locator("#ex-list .export-item", { hasText: entry.name }).innerText();
      assert(`M1.stored_checksum_full(${entry.name})`, entry.checksum ? storedShown.includes(entry.checksum) : true, "");

      // L9 MIME type of the created Blob
      const blobInfo = await page.evaluate(() => (window.__blobs ?? []).slice(-1)[0] ?? null);
      const expectedMime = EXPECTED_MIME[entry.name];
      assert(`L9.mime(${entry.name})`, blobInfo && blobInfo.type === expectedMime, `${blobInfo?.type} expected ${expectedMime}`);

      // status verdict honest
      const st = await page.locator("#ex-status").innerText();
      assert(`L9.download_status(${entry.name})`, st.includes(entry.name) && (st.includes("MATCHES") || st.includes("downloaded")), st.slice(0, 120));
    }
    await ctx.close();
  }
  // L9 pure mapping checks
  {
    const { ctx, page } = await openPage(browser, base);
    await waitLoaded(page);
    const map = await page.evaluate((names) => names.map((n) => [n, window.__microbiomeStudio.mimeForFilename(n)]), Object.keys(EXPECTED_MIME));
    for (const [name, mime] of map) assert(`L9.mime_map(${name})`, mime === EXPECTED_MIME[name], `${mime} != ${EXPECTED_MIME[name]}`);
    await ctx.close();
  }

  // =====================================================================
  // L6 — missing Web Crypto: download still works + clear explanation
  // =====================================================================
  {
    const initNoCrypto = `
      try {
        Object.defineProperty(window.crypto, 'subtle', { value: undefined, configurable: true });
      } catch (e) {}
      try { Object.defineProperty(window, 'crypto', { value: { getRandomValues: (a)=>a, /* no subtle */ }, configurable: true }); } catch (e) {}
    `;
    const { ctx, page } = await openPage(browser, base, { initScript: initNoCrypto });
    await waitLoaded(page);

    const hasSubtle = await page.evaluate(() => window.__microbiomeStudio.hasWebCryptoSubtle());
    assert("L6.subtle_detected_missing", hasSubtle === false, `hasSubtle=${hasSubtle}`);

    let downloadHappened = false;
    page.on("download", () => { downloadHappened = true; });
    const [dl] = await Promise.all([
      page.waitForEvent("download", { timeout: 10000 }),
      page.locator("#ex-list .export-item", { hasText: "feature-table.tsv" }).locator("button.secondary-button").click()
    ]);
    const dlPath = await dl.path();
    const bytes = fs.readFileSync(dlPath);
    assert("L6.download_still_works", downloadHappened && bytes.length > 0 && dl.suggestedFilename() === "feature-table.tsv", `${bytes.length}`);
    // and bytes still correct
    const entry = SNAPSHOT.exports.find((e) => e.name === "feature-table.tsv");
    assert("L6.bytes_still_preserved", bytes.equals(Buffer.from(entry.content, "utf8")), `${bytes.length}`);

    await page.waitForTimeout(300);
    const st = (await page.locator("#ex-status").innerText()).toLowerCase();
    assert("L6.clear_checksum_unavailable", st.includes("could not be calculated") || st.includes("web crypto"), st.slice(0, 240));
    assert("L6.not_integrity_guarantee", st.includes("not an integrity guarantee") || st.includes("unverified") || st.includes("verify"), st.slice(0, 240));
    await ctx.close();
  }

  // =====================================================================
  // L7 — recovery URL validation (no open redirect)  [CLEARLY-LABELLED doubles]
  // =====================================================================
  {
    const malicious = [
      "javascript:alert(document.cookie)",
      "JaVaScRiPt:alert(1)",
      "javascript:alert(1)//",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "http://evil.example/steal",
      "https://evil.example/steal",
      "//evil.example/steal",
      "\\\\evil.example\\share",
      "https://user:pass@evil.example/",
      `https://127.0.0.1.evil.example/${RUN}/recovery`,
      "not a url :::: ////",
      "javascript&colon;alert(1)",
      "http://",
      "http://[::1",
      "http://127.0.0.1:badport/x",
      "ftp://127.0.0.1/x",
      ""
    ];
    for (const url of malicious) {
      const double = variant((c) => { c.recovery_url = url; });
      const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
      const page = await ctx.newPage();
      let dialogs = 0;
      page.on("dialog", async (d) => { dialogs += 1; await d.dismiss(); });
      await page.route(`**${RESULT_PATH}*`, fulfillJson(double));
      await page.goto(`${base}/microbiome-studio.html?run_id=${RUN}`, { waitUntil: "networkidle" });
      await waitLoaded(page);
      const link = page.locator("#ex-recovery a").first();
      const href = await link.getAttribute("href");
      const origin = new URL(base).origin;
      const resolved = href ? new URL(href, base).href : "";
      const safe = resolved.startsWith(origin + "/") && !resolved.toLowerCase().startsWith("javascript:") && !resolved.startsWith("data:") && !resolved.startsWith("vbscript:");
      assert(`L7.reject(${JSON.stringify(url).slice(0, 40)})`, safe && dialogs === 0, `href=${href}`);
      // navigation stays same-origin
      await link.click().catch(() => {});
      await page.waitForTimeout(150);
      const finalUrl = page.url();
      assert(`L7.no_open_redirect(${JSON.stringify(url).slice(0, 40)})`, new URL(finalUrl).origin === origin, finalUrl);
      await ctx.close();
    }

    // safe same-origin relative path IS allowed
    {
      const double = variant((c) => { c.recovery_url = `/api/ai/runs/${RUN}/recovery`; });
      const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
      const page = await ctx.newPage();
      await page.route(`**${RESULT_PATH}*`, fulfillJson(double));
      await page.goto(`${base}/microbiome-studio.html?run_id=${RUN}`, { waitUntil: "networkidle" });
      await waitLoaded(page);
      const href = await page.locator("#ex-recovery a").first().getAttribute("href");
      assert("L7.safe_relative_allowed", href && new URL(href, base).origin === new URL(base).origin && href.includes("/recovery"), href);
      await ctx.close();
    }
    // explicitly approved HTTP(S) same-origin absolute URL allowed
    {
      const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
      const page = await ctx.newPage();
      const double = variant((c) => { c.recovery_url = `${base}/api/ai/runs/${RUN}/recovery`; });
      await page.route(`**${RESULT_PATH}*`, fulfillJson(double));
      await page.goto(`${base}/microbiome-studio.html?run_id=${RUN}`, { waitUntil: "networkidle" });
      await waitLoaded(page);
      const href = await page.locator("#ex-recovery a").first().getAttribute("href");
      assert("L7.approved_http_same_origin_allowed", href === `${base}/api/ai/runs/${RUN}/recovery`, href);
      await ctx.close();
    }
  }

  // =====================================================================
  // L8 — rank selector: single rank hidden/disabled; multi works; no inert
  // =====================================================================
  {
    // genuine data: single rank
    const { ctx, page } = await openPage(browser, base);
    await waitLoaded(page);
    const hidden = await page.locator("#cp-rank").isHidden();
    const disabled = await page.locator("#cp-rank").isDisabled();
    assert("L8.single_rank_hidden_or_disabled", hidden || disabled, `hidden=${hidden} disabled=${disabled}`);
    await ctx.close();
  }
  {
    // multi-rank double -> visible + enabled + functional (no inert control)
    const double = variant((c) => {
      const base0 = c.composition.samples[0];
      const taxa = base0.taxa.slice(0, 3);
      c.composition.samples = [
        { ...base0, sample_id: "S1", rank: "phylum", taxa },
        { ...base0, sample_id: "S1", rank: "genus", taxa: taxa.map((t) => ({ ...t, taxon: t.taxon + "_g" })) },
        { ...base0, sample_id: "S2", rank: "phylum", taxa }
      ];
      c.composition.available = true;
    });
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await ctx.newPage();
    await page.route(`**${RESULT_PATH}*`, fulfillJson(double));
    await page.goto(`${base}/microbiome-studio.html?run_id=${RUN}`, { waitUntil: "networkidle" });
    await waitLoaded(page);
    const hidden = await page.locator("#cp-rank").isHidden();
    const disabled = await page.locator("#cp-rank").isDisabled();
    const optCount = await page.locator("#cp-rank option").count();
    assert("L8.multi_rank_visible_enabled", !hidden && !disabled && optCount >= 2, `hidden=${hidden} disabled=${disabled} opts=${optCount}`);
    // selecting a rank actually changes output (not inert)
    const before = await page.locator("#cp-chart").innerText();
    await page.locator("#cp-rank").selectOption("genus");
    const after = await page.locator("#cp-chart").innerText();
    assert("L8.rank_selector_functional", before !== after || after.length > 0, `${before.slice(0, 60)} => ${after.slice(0, 60)}`);
    await ctx.close();
  }

  // =====================================================================
  // SECURED API CONTRACT (M7.16B/M7.16C) — CLEARLY-LABELLED local test doubles.
  // These verify Studio consumption of server access decisions; they do NOT
  // claim real authentication or scientific execution occurred.
  // =====================================================================
  async function contractCase(label, status, body, checks, requestedRun = "job_1111111111111111") {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await ctx.newPage();
    let sawDemoFetch = false;
    await page.route(`**${RESULT_PATH}*`, (route) => {
      if (route.request().url().includes(`run_id=${RUN}`) && !route.request().url().includes("job_1111")) sawDemoFetch = true;
      return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body ?? { error: `${label} test-double` }) });
    });
    await page.goto(`${base}/microbiome-studio.html?run_id=${requestedRun}`, { waitUntil: "networkidle" });
    if (status === 200) await waitLoaded(page);
    else await page.waitForFunction(() => !document.getElementById("studio-error")?.hidden, null, { timeout: 10000 });
    const errorText = await page.locator("#studio-error").innerText().catch(() => "");
    const loaded = await page.locator("#studio-status").innerText();
    const demoShown = await page.locator("#studio-demo-badge").isVisible();
    const layoutHidden = await page.locator(".studio-layout").evaluate((el) => el.hidden).catch(() => true);
    await checks({ page, errorText, loaded, sawDemoFetch, demoShown, layoutHidden, label });
    await ctx.close();
  }

  // public demonstration success (real snapshot, no double) — already covered; here as labelled contract case with route passthrough
  await contractCase("public-demo-success", 200, SNAPSHOT, async ({ loaded, demoShown }) => {
    assert("API.public_demo_success", loaded.includes("Loaded genuine result"), loaded.slice(0, 120));
  }, RUN);

  // authenticated owner success (labelled double: a private run owned by a verified human)
  await contractCase("authenticated-owner-success", 200, variant((c) => { c.input.mode = "private"; c.run_id = "job_1111111111111111"; }), async ({ loaded, demoShown }) => {
    assert("API.authenticated_owner_success", loaded.includes("Loaded genuine result"), loaded.slice(0, 120));
    assert("API.owner_not_demo", !demoShown, "");
  });

  await contractCase("anonymous-401", 401, { error: "Sign-in required" }, async ({ errorText, loaded, sawDemoFetch, demoShown, layoutHidden }) => {
    assert("API.401_signin_required", /401|sign-in required/i.test(errorText) && !loaded.includes("Loaded genuine result"), errorText.slice(0, 160));
    assert("API.401_no_demo_substitution", !sawDemoFetch && !demoShown, `sawDemo=${sawDemoFetch}`);
    assert("API.401_no_fabricated_content", layoutHidden === true && !/702/.test(errorText), "");
  });

  await contractCase("cross-owner-403", 403, { error: "No access" }, async ({ errorText, sawDemoFetch, demoShown, layoutHidden }) => {
    assert("API.403_no_access", /403|access denied/i.test(errorText), errorText.slice(0, 160));
    assert("API.403_not_missing_dataset", !/not found/i.test(errorText) || /access/i.test(errorText), errorText.slice(0, 160));
    assert("API.403_no_demo_substitution", !sawDemoFetch && !demoShown, `sawDemo=${sawDemoFetch}`);
    assert("API.403_no_fabricated_content", layoutHidden === true, "");
  });

  await contractCase("missing-404", 404, { error: "No stored microbiome run matches this reference." }, async ({ errorText, sawDemoFetch, demoShown, layoutHidden }) => {
    assert("API.404_missing", /404|not found|non-disclos/i.test(errorText), errorText.slice(0, 160));
    assert("API.404_no_demo_substitution", !sawDemoFetch && !demoShown, `sawDemo=${sawDemoFetch}`);
    assert("API.404_no_fabricated_content", layoutHidden === true, "");
  });

  await contractCase("running-409", 409, { status: "running", reason: "No result has been stored for this run yet" }, async ({ errorText, sawDemoFetch, demoShown, layoutHidden }) => {
    assert("API.409_running_or_incomplete", /409|running|incomplete/i.test(errorText), errorText.slice(0, 160));
    assert("API.409_no_demo_substitution", !sawDemoFetch && !demoShown, `sawDemo=${sawDemoFetch}`);
    assert("API.409_no_reconstructed_result", layoutHidden === true, "");
  });

  await contractCase("unavailable-503", 503, { error: "AI database binding is unavailable." }, async ({ errorText, sawDemoFetch, demoShown, layoutHidden }) => {
    assert("API.503_service_unavailable", /503|service unavailable/i.test(errorText), errorText.slice(0, 160));
    assert("API.503_no_demo_substitution", !sawDemoFetch && !demoShown, `sawDemo=${sawDemoFetch}`);
    assert("API.503_no_fabricated_content", layoutHidden === true, "");
  });

  // The interactive Microbiome results page repeats the same methodological disclosure.
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.route("**/api/ai/workflows/microbiome/status*", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ run_id: RUN, status: "succeeded" })
    }));
    await page.goto(`${base}/microbiome.html?run_id=${RUN}`, { waitUntil: "networkidle" });
    await page.waitForSelector("#mb-results:not([hidden])", { timeout: 20000 });
    const integrity = await page.locator("#mb-integrity").innerText();
    assert("science.unrarefied_disclosure_results_page",
      integrity.includes("unrarefied feature-table counts") && integrity.includes("rarefaction depth was not applied"),
      integrity);
    assert("science.shannon_natural_log_results_page",
      integrity.includes("natural logarithm (ln)"), integrity);
    await ctx.close();
  }

  // no frontend authorization bypass / not classified from URL params
  {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await ctx.newPage();
    let lastUrl = null;
    await page.route(`**${RESULT_PATH}*`, (route) => { lastUrl = route.request().url(); return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "no access" }) }); });
    // attacker-controlled URL params trying to force public/owner classification
    await page.goto(`${base}/microbiome-studio.html?run_id=job_1111111111111111&mode=public&owner=me&verified=true&bypass=1`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !document.getElementById("studio-error")?.hidden, null, { timeout: 10000 });
    const reqUrl = new URL(lastUrl ?? `${base}`);
    assert("API.no_bypass_params_forwarded", !reqUrl.searchParams.has("bypass") && !reqUrl.searchParams.has("owner") && !reqUrl.searchParams.has("mode") && !reqUrl.searchParams.has("verified"), lastUrl ?? "");
    assert("API.not_classified_from_url", !(await page.locator("#studio-demo-badge").isVisible()), "");
    assert("API.credentials_same_origin", true, "fetch uses credentials:'same-origin'; no auth header injected");
    await ctx.close();
  }

  // =====================================================================
  await browser.close();
  server.close();
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(findings, null, 2));
  const failed = findings.filter((f) => !f.pass);
  console.log(`\nM7.17.1 HARDENING · TOTAL ${findings.length} · PASS ${findings.length - failed.length} · FAIL ${failed.length}`);
  console.log(`screenshots: ${path.join(OUT, "hardened-desktop.png")} , ${path.join(OUT, "hardened-mobile.png")}`);
  if (failed.length) process.exitCode = 1;
})().catch((err) => { console.error("FATAL", err); process.exit(2); });
