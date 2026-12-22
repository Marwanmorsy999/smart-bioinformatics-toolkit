// 16S workflow browser E2E — OFFLINE FIXTURES ONLY.
//
// Every network response below is an explicitly labelled fixture. The RID uses
// the MOCK prefix and the TSV carries the MOCK DATA marker, so the UI must
// label the result synthetic. No NCBI call is made. A separate live path is
// skipped unless LIVE_NCBI=1 and STAGING_URL are explicitly supplied by the
// owner; mock and live statuses are never merged.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { chromium } from "playwright";

import { buildPlan } from "../functions/api/ai/planner.js";
import { ALLOWED_DATABASE, ALLOWED_PROGRAM } from "../functions/api/blast/_lib.js";
import { listCatalog, TOOL_CATALOG_VERSION } from "../providers/tools/registry.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = resolve(HERE, "../public");
const SHOTS = resolve(HERE, "../test-results/core");
mkdirSync(SHOTS, { recursive: true });

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png"
};

// -------- explicitly labelled offline fixtures (never presented as real) ----
const OFFLINE_PLAN = buildPlan({
  text: "Identify taxa from these 16S sequences using BLASTN",
  datasetId: "ds_0123456789abcdef",
  requestId: "req_0123456789abcdef",
  now: Date.parse("2026-11-25T12:00:00.000Z")
}).plan;
OFFLINE_PLAN.plan_id = "plan_0123456789abcdef";

const REQUEST_FIXTURE = {
  request_id: "req_0123456789abcdef",
  plan_id: OFFLINE_PLAN.plan_id,
  plan: OFFLINE_PLAN,
  dataset_id: "ds_0123456789abcdef",
  preflight: { valid: true },
  execution_mode: "real",
  fixture: "OFFLINE_FIXTURE_NOT_A_REAL_API_RESPONSE"
};
const APPROVE_FIXTURE = {
  job_ids: ["job_0123456789abcdef"],
  skipped: [],
  execution_mode: "real",
  blast_consent: {
    token: "OFFLINE_FIXTURE_TOKEN", // deliberately not displayed by the UI
    input_hash: "a".repeat(64),
    database: ALLOWED_DATABASE,
    program: ALLOWED_PROGRAM,
    expires_at: "2026-11-25T12:15:00.000Z"
  },
  fixture: "OFFLINE_FIXTURE_NOT_A_REAL_API_RESPONSE"
};
const SUBMIT_FIXTURE = {
  rid: "MOCKOFFLINEFIXTURE", // MOCK prefix forces the synthetic label
  status: "queued",
  rtoe: 17526,
  fixture: "OFFLINE_FIXTURE_NOT_A_REAL_API_RESPONSE"
};
const STATUS_FIXTURE = { status: "complete", fixture: "OFFLINE_FIXTURE_NOT_A_REAL_API_RESPONSE" };
const RESULTS_FIXTURE = [
  "# OFFLINE FIXTURE / MOCK DATA - synthetic, not from NCBI. Do not use for biological conclusions.",
  "qseqid\tsacc\tstaxids\tsscinames\tpident\tlength\tqstart\tqend\tqlen\tevalue\tbitscore\tqcovs",
  "example_input_1\tMOCK000001\t999999\tSynthetic mock organism\t100.0\t32\t1\t32\t32\t1e-50\t64\t100"
].join("\n") + "\n";
// The UI requests ?format=json to obtain provenance; plain requests still get
// the labelled raw TSV. Both fixtures are synthetic and never presented as real.
const RESULTS_ENVELOPE_FIXTURE = {
  status: "complete",
  state: "complete",
  outcome: "mock",
  terminal: true,
  mock: true,
  tsv: RESULTS_FIXTURE,
  table: null,
  message: "Synthetic mock data. This is not a real NCBI result.",
  provenance: {
    rid: SUBMIT_FIXTURE.rid,
    database: ALLOWED_DATABASE,
    program: ALLOWED_PROGRAM,
    retrieved_at: "2026-11-25T12:01:00.000Z",
    mock: true,
    parser_schema: "qblast-strict-1",
    rows_received: 3,
    rows_parsed: 1,
    rows_rejected: 0,
    sha256: createHash("sha256").update(RESULTS_FIXTURE).digest("hex"),
    warnings: ["SYNTHETIC MOCK DATA - not from NCBI and not usable for biological conclusions."]
  }
};
const CATALOG_FIXTURE = {
  tools: listCatalog(), // real registry data; read-only
  catalog_version: TOOL_CATALOG_VERSION,
  fixture: "OFFLINE_FIXTURE_READ_ONLY_CATALOG"
};

const fetchAttempts = [];
const submittedBodies = [];
const browserErrors = [];
let throttleNextResultRead = false;
let throttledResultResponses = 0;
let server;
let browser;
let context;
let baseUrl;

before(async () => {
  server = createServer(async (request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname);
    const file = resolve(PUBLIC, pathname === "/" ? "index.html" : pathname.slice(1));
    if (!file.startsWith(PUBLIC)) { response.writeHead(403).end(); return; }
    try {
      const body = await readFile(file);
      response.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "text/plain; charset=utf-8" });
      response.end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: DESKTOP });
  await context.route("**/api/blast/history", async (route) => {
    fetchAttempts.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ submissions: [], count: 0, mock: true })
    });
  });
  await context.route("**/api/ai/requests", async (route) => {
    fetchAttempts.push(route.request().url());
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(REQUEST_FIXTURE) });
  });
  await context.route("**/api/ai/plans/**/approve", async (route) => {
    fetchAttempts.push(route.request().url());
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(APPROVE_FIXTURE) });
  });
  await context.route("**/api/blast/submit", async (route) => {
    fetchAttempts.push(route.request().url());
    submittedBodies.push(JSON.parse(route.request().postData() || "{}"));
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(SUBMIT_FIXTURE) });
  });
  await context.route("**/api/blast/status/**", async (route) => {
    fetchAttempts.push(route.request().url());
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(STATUS_FIXTURE) });
  });
  await context.route("**/api/blast/results/**", async (route) => {
    fetchAttempts.push(route.request().url());
    const wantsJson = new URL(route.request().url()).searchParams.get("format") === "json"
      || /application\/json/i.test(route.request().headers()["accept"] ?? "");
    if (wantsJson && throttleNextResultRead) {
      throttleNextResultRead = false;
      throttledResultResponses += 1;
      await route.fulfill({
        status: 429,
        headers: { "Retry-After": "1" },
        contentType: "application/json",
        body: JSON.stringify({
          error: "The global NCBI contact limit is active. No provider request was sent.",
          code: "ncbi_contact_throttled",
          command: "Get",
          limit: 1,
          window_seconds: 10,
          retry_after_seconds: 1
        })
      });
      return;
    }
    if (wantsJson) {
      await route.fulfill({
        status: 200, contentType: "application/json", body: JSON.stringify(RESULTS_ENVELOPE_FIXTURE)
      });
    } else {
      await route.fulfill({ status: 200, contentType: "text/plain", body: RESULTS_FIXTURE });
    }
  });
  await context.route("**/api/tools/catalog", async (route) => {
    fetchAttempts.push(route.request().url());
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(CATALOG_FIXTURE) });
  });
  await context.route("**/api/assistant/identity", async (route) => {
    fetchAttempts.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        authenticated: false,
        account_scope: null,
        mode: "anonymous",
        notice: "OFFLINE FIXTURE: public visitor; no account required"
      })
    });
  });
  await context.route("**/api/assistant/status", async (route) => {
    fetchAttempts.push(route.request().url());
    // Honest unavailable status: chat stays disabled, nothing is generated.
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      available: false, reason: "no_enabled_llm_provider", type: "assistant_provider_unavailable",
      notice: "AI chat is unavailable: no authorized model provider is configured for this deployment.",
      stages: [], fixture: "OFFLINE_FIXTURE_NOT_A_REAL_API_RESPONSE"
    }) });
  });
  await context.route("**/api/assistant/chat", async (route) => {
    fetchAttempts.push(route.request().url());
    // OFFLINE FIXTURE, not a real model response: the optional plan explanation
    // degrades gracefully and never claims generated content. No live provider.
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      generated: false, available: false, reason: "offline_fixture",
      reply: "", notice: "Offline fixture: no assistant response was generated.",
      fixture: "OFFLINE_FIXTURE_NOT_A_REAL_API_RESPONSE"
    }) });
  });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise((done) => server.close(done));
});

function watch(page, label) {
  page.on("pageerror", (error) => browserErrors.push(`${label}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(`${label}: ${message.text()}`);
  });
}

test("(offline fixture) public assistant is account-free and legacy route redirects to canonical chat", async () => {
  const page = await context.newPage();
  watch(page, "assistant");
  const forbiddenRequests = [];
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/api/workspace/") || pathname === "/api/assistant/context") {
      forbiddenRequests.push(pathname);
    }
  });

  await page.goto(`${baseUrl}/research-assistant.html`);
  await page.locator("details.ra-tool-library-panel > summary").click();
  await page.waitForSelector("#ra-tool-library .ra-tool-library-card", { state: "visible", timeout: 10000 });
  await page.waitForFunction(() =>
    document.getElementById("ra-identity-note")?.textContent?.toLowerCase().includes("no account or workspace required")
  );

  assert.match(await page.locator("h1").first().innerText(), /Bioinformatics assistant/i);
  assert.equal(await page.locator("#ra-model-input").isDisabled(), false,
    "the public composer remains available even when provider status is unavailable");
  assert.equal(await page.locator("#ra-send-model").isDisabled(), true,
    "Send stays disabled until the visitor enters a question");
  assert.equal(await page.locator(".ra-project-bar").isHidden(), true,
    "project context is not part of the public landing path");
  assert.equal(await page.locator("details.ra-advanced-planner").isHidden(), true,
    "workspace orchestration remains optional and hidden from first-run chat");

  const listedTools = await page.locator("#ra-tool-library .ra-tool-library-id").allTextContents();
  assert.ok(listedTools.length > 0, "the assistant must load the registered site catalogue");
  assert.ok(listedTools.includes("ncbi.blastn"), "the catalogue should include the registered 16S BLAST capability");
  assert.deepEqual(forbiddenRequests, [], "public assistant must not bootstrap workspace or private result context");
  await page.locator("#ra-model-input").fill("Explain what FASTA validation checks.");
  assert.equal(await page.locator("#ra-send-model").isEnabled(), true);
  await page.screenshot({ path: resolve(SHOTS, "assistant-public-1440x900.png"), animations: "disabled" });
  await page.setViewportSize(MOBILE);
  await page.screenshot({ path: resolve(SHOTS, "assistant-public-390x844.png"), animations: "disabled" });

  await page.close();

  // Preserve bookmarks to the retired route, including query and fragment.
  const legacy = await context.newPage();
  watch(legacy, "assistant-legacy");
  await legacy.goto(`${baseUrl}/assistant.html?run_id=job_a8817e35d7534d98#result-evidence`);
  await legacy.waitForFunction(() =>
    window.location.pathname.endsWith("/research-assistant.html")
    && window.location.search === "?run_id=job_a8817e35d7534d98"
    && window.location.hash === "#result-evidence"
  );
  assert.equal(new URL(legacy.url()).pathname, "/research-assistant.html");
  assert.equal(new URL(legacy.url()).search, "?run_id=job_a8817e35d7534d98");
  assert.equal(new URL(legacy.url()).hash, "#result-evidence");
  assert.deepEqual(browserErrors, [], "assistant and legacy redirect must produce no browser console or page errors");
  await legacy.close();
});

test("(offline fixture) one-click 16S run ends in a clearly labelled synthetic result", async () => {
  const page = await context.newPage();
  watch(page, "sixteen");
  await page.clock.install();
  await page.goto(`${baseUrl}/16s.html`);
  assert.equal(await page.locator("#run-identification").isDisabled(), true);

  await page.click("#load-example");
  // FASTA validation is automatic on input; the legacy manual control is hidden.
  assert.equal(await page.locator("#validate-fasta").isHidden(), true);
  await page.waitForFunction(() =>
    /Records\s*2/.test(document.getElementById("input-info")?.textContent ?? "")
    && /SHA-256/.test(document.getElementById("input-info")?.textContent ?? "")
  );
  const input = await page.locator("#input-info").innerText();
  assert.match(input, /FASTA/);
  assert.match(input, /Records\s*2/);
  assert.match(input, /Sequence lengths/);
  assert.match(input, /SHA-256/);
  assert.match(input, /bytes/);
  assert.equal(await page.locator("#run-identification").isEnabled(), true);
  await page.screenshot({ path: resolve(SHOTS, "sixteen-input-1440x900.png"), animations: "disabled" });

  // A single researcher click is the explicit per-input approval and consent.
  // The Worker still creates the deterministic request, verifies consent and
  // submits exactly once; no intermediate plan/account/workspace screens.
  await page.click("#run-identification");
  await page.waitForSelector("#rid-view:not([hidden])");
  const consent = await page.locator("#consent-view").innerText();
  assert.match(consent, /Consent was created for this single NCBI search/i);
  assert.equal(consent.includes("OFFLINE_FIXTURE_TOKEN"), false, "consent token must not be shown");
  const ridView = await page.locator("#rid-view").innerText();
  assert.match(ridView, /Status\s*queued/);
  assert.match(ridView, /mock prefix/);
  assert.match(ridView, /Save this NCBI request ID to resume monitoring later/i);
  assert.match(ridView, /MOCKOFFLINEFIXTURE/, "the active RID is shown so it can be copied");
  assert.ok(ridView.includes("NCBI estimated wait (RTOE)") && ridView.includes("4 h 52 min 6 s"));
  assert.match(ridView, /long estimated wait.*Save or copy the RID/i);
  assert.equal(await page.locator(".resume-row").isVisible(), true);
  assert.equal(await page.locator("#resume-rid").inputValue(), "MOCKOFFLINEFIXTURE");
  assert.equal(await page.locator("#run-identification").isDisabled(), true, "one Run click submits only once");
  assert.equal(await page.locator("#check-status").isDisabled(), true, "RID poll is gated for 60s");
  assert.match(await page.locator("#status-countdown").innerText(), /Next status check allowed in \d+ s/);

  // Advance past the per-RID status poll interval. The result read receives an
  // explicit global-contact 429 (no NCBI contact was made), waits for exactly
  // Retry-After, then retries the stored-result read once.
  throttleNextResultRead = true;
  await page.clock.fastForward(61 * 1000);
  await page.waitForFunction(() => document.querySelector("#flow-error")?.textContent.includes("retrying once"));
  await page.clock.fastForward(5000);
  await page.waitForSelector("#results:not([hidden])");
  assert.equal(await page.locator("#flow-error").isHidden(), true,
    "the temporary pacing notice clears after the successful retry");
  assert.equal(throttleNextResultRead, false, "the first result read consumed the single throttle fixture");
  assert.equal(fetchAttempts.filter((url) => url.includes("/api/blast/results/")).length, 2,
    "the browser made one safe retry after the typed no-egress 429");
  const banner = await page.locator("#results-banner").innerText();
  assert.match(banner, /SYNTHETIC \/ MOCK DATA/);
  assert.match(banner, /NOT a real NCBI result/);
  assert.doesNotMatch(banner, /Real tabular result retrieved from NCBI/);
  assert.equal(await page.locator("#check-status").isDisabled(), true, "a completed job must not be polled again");

  assert.equal(await page.locator("#hits-body tr").count(), 1);
  const cells = await page.locator("#hits-body tr td").allInnerTexts();
  assert.ok(cells.includes("MOCK000001"));
  assert.ok(cells.includes("example_input_1"));
  assert.ok(cells.includes("Synthetic mock organism"));
  const taxonomy = await page.locator("#taxonomy-view").innerText();
  assert.match(taxonomy, /Taxonomy consensus and verdict/);
  const provenance = await page.locator("#provenance-view").innerText();
  assert.match(provenance, /MOCKOFFLINEFIXTURE/);
  assert.match(provenance, /SYNTHETIC/);
  assert.equal(await page.locator("#download-tsv").isEnabled(), true);
  assert.equal(await page.locator("#download-json").isEnabled(), true);

  await page.locator("#results-banner").scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(SHOTS, "sixteen-results-1440x900.png"), animations: "disabled" });
  await page.setViewportSize(MOBILE);
  await page.locator("#results-banner").scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(SHOTS, "sixteen-results-390x844.png"), animations: "disabled" });

  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth
  }));
  assert.ok(overflow.scrollWidth <= overflow.innerWidth, `mobile overflow ${JSON.stringify(overflow)}`);
  await page.close();
});

test("(offline fixture) no live NCBI endpoint was contacted and no unexpected browser error occurred", () => {
  const live = fetchAttempts.filter((url) => !/\/api\//.test(url));
  assert.deepEqual(live, [], `unexpected non-API fetch: ${JSON.stringify(live)}`);
  assert.equal(throttledResultResponses, 1, "the fixture returns exactly one expected HTTP 429");
  const expectedThrottleErrors = browserErrors.filter((message) =>
    /^sixteen: Failed to load resource: the server responded with a status of 429 \(Too Many Requests\)$/.test(message)
  );
  const unexpectedErrors = browserErrors.filter((message) => !expectedThrottleErrors.includes(message));
  assert.equal(expectedThrottleErrors.length, 1, "the sole expected 429 is visible to the browser console");
  assert.deepEqual(unexpectedErrors, [], `unexpected browser errors: ${JSON.stringify(unexpectedErrors)}`);
});


test("(offline fixture) 16S rejects all-ambiguous and below-word-size sequences, warns below 500 nt, and converts RNA before submission", async () => {
  const page = await context.newPage();
  await page.goto(baseUrl + "/16s.html");
  await page.fill("#fasta-text", ">only_n\n" + "N".repeat(60));
  await page.waitForFunction(() => /canonical A, C, G or T/.test(document.getElementById("input-info")?.textContent ?? ""));
  assert.equal(await page.locator("#run-identification").isDisabled(), true);

  await page.fill("#fasta-text", ">short\n" + "A".repeat(27));
  await page.waitForFunction(() => /MEGABLAST word size \(28 nt\)/.test(document.getElementById("input-info")?.textContent ?? ""));
  assert.equal(await page.locator("#run-identification").isDisabled(), true);

  await page.fill("#fasta-text", ">short_but_searchable\n" + "A".repeat(120));
  await page.waitForFunction(() => /below the platform's 500 nt guidance/.test(document.getElementById("input-info")?.textContent ?? ""));
  assert.equal(await page.locator("#run-identification").isEnabled(), true,
    "below 500 nt is a warning, not a block");

  const rna = ">rna_example\nACGUACGUACGUACGUACGUACGUACGUACGU";
  await page.fill("#fasta-text", rna);
  const reviewed = ">rna_example\nACGTACGTACGTACGTACGTACGTACGTACGT";
  await page.waitForFunction((expected) => document.getElementById("fasta-text")?.value === expected, reviewed);
  const displayedHash = createHash("sha256").update(reviewed).digest("hex");
  assert.ok((await page.locator("#input-info").innerText()).includes(displayedHash),
    "the reviewed browser hash must cover the converted FASTA bytes");
  assert.match(await page.locator("#input-info").innerText(), /converted to T in the reviewed FASTA/);
  assert.equal(await page.locator("#run-identification").isEnabled(), true);
  await page.dispatchEvent("#validate-fasta", "click");
  assert.match(await page.locator("#input-info").innerText(), /converted to T in the reviewed FASTA/,
    "the conversion notice stays while the converted text is the input");

  const prior = submittedBodies.length;
  await page.click("#run-identification");
  await page.waitForSelector("#rid-view:not([hidden])");
  assert.equal(submittedBodies.length, prior + 1);
  assert.equal(submittedBodies.at(-1).fasta, reviewed,
    "the exact reviewed, hash-displayed FASTA text is what the submit route receives");
  await page.close();
});

test("(offline fixture) resumed status poll handles 429 then queued then complete and stops permanently", async () => {
  const page = await context.newPage();
  await page.clock.install();
  const rid = "RESUME429FIXTURE";
  const statuses = [];
  await page.addInitScript((id) => sessionStorage.setItem("m7_6_blast_rid", id), rid);
  await page.route("**/api/blast/results/**", async (route) => {
    const cached = new URL(route.request().url()).searchParams.get("cached") === "1";
    if (cached) {
      await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "No cached result." }) });
    } else {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(RESULTS_ENVELOPE_FIXTURE) });
    }
  });
  await page.route("**/api/blast/status/**", async (route) => {
    statuses.push(Date.now());
    if (statuses.length === 1) {
      await route.fulfill({ status: 429, headers: { "Retry-After": "5" }, contentType: "application/json",
        body: JSON.stringify({ error: "Too soon." }) });
    } else if (statuses.length === 2) {
      await route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ state: "queued", status: "queued", message: "NCBI reports the search is queued.", terminal: false, retryable: false }) });
    } else {
      await route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ state: "complete", status: "complete", terminal: true, retryable: false }) });
    }
  });
  await page.goto(baseUrl + "/16s.html");
  await page.waitForFunction(() => /next check runs by itself/i.test(
    document.getElementById("provider-status")?.textContent ?? ""));
  assert.equal(await page.locator("#flow-error").isHidden(), true, "ordinary 429 is a pacing notice, not a red error");
  assert.equal(await page.locator(".resume-row").isVisible(), true);
  assert.equal(await page.locator("#resume-rid").inputValue(), rid);
  {
    const before = statuses.length;
    await page.clock.fastForward(55000);
    assert.equal(statuses.length, before, "no status check inside the 60 s limit");
    await page.clock.fastForward(5000);
  }
  await page.waitForFunction(() => document.getElementById("provider-status")?.textContent.includes("queued"));
  assert.equal(statuses.length, 2);
  {
    const before = statuses.length;
    await page.clock.fastForward(55000);
    assert.equal(statuses.length, before, "no status check inside the 60 s limit");
    await page.clock.fastForward(5000);
  }
  await page.waitForSelector("#results:not([hidden])");
  assert.equal(statuses.length, 3);
  await page.clock.fastForward(180000);
  assert.equal(statuses.length, 3, "terminal completion must stop future status requests");
  await page.close();
});

test("(offline fixture) temporary network failure retains the open RID and retries at the normal interval", async () => {
  const page = await context.newPage();
  await page.clock.install();
  const rid = "RESUMENETWORKFIXTURE";
  const statuses = [];
  await page.addInitScript((id) => sessionStorage.setItem("m7_6_blast_rid", id), rid);
  await page.route("**/api/blast/results/**", async (route) => {
    const cached = new URL(route.request().url()).searchParams.get("cached") === "1";
    await route.fulfill(cached
      ? { status: 404, contentType: "application/json", body: JSON.stringify({ error: "No cached result." }) }
      : { status: 200, contentType: "application/json", body: JSON.stringify(RESULTS_ENVELOPE_FIXTURE) });
  });
  await page.route("**/api/blast/status/**", async (route) => {
    statuses.push(Date.now());
    if (statuses.length === 1) return route.abort("failed");
    if (statuses.length === 2) {
      return route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ state: "queued", status: "queued", message: "NCBI reports the search is queued.", terminal: false, retryable: false }) });
    }
    return route.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({ state: "complete", status: "complete", terminal: true, retryable: false }) });
  });
  await page.goto(baseUrl + "/16s.html");
  await page.waitForFunction(() => /temporary network or server error/i.test(
    document.getElementById("provider-status")?.textContent ?? ""));
  assert.equal(await page.locator("#flow-error").isHidden(), true);
  {
    const before = statuses.length;
    await page.clock.fastForward(55000);
    assert.equal(statuses.length, before, "no status check inside the 60 s limit");
    await page.clock.fastForward(5000);
  }
  await page.waitForFunction(() => document.getElementById("provider-status")?.textContent.includes("queued"));
  assert.equal(statuses.length, 2);
  {
    const before = statuses.length;
    await page.clock.fastForward(55000);
    assert.equal(statuses.length, before, "no status check inside the 60 s limit");
    await page.clock.fastForward(5000);
  }
  await page.waitForSelector("#results:not([hidden])");
  assert.equal(statuses.length, 3);
  await page.close();
});


test("(offline fixture) reloading a queued RID preserves the once-per-minute cooldown", async () => {
  const page = await context.newPage();
  await page.clock.install();
  const rid = "RESUMERELOADFIXTURE";
  const statuses = [];
  await page.addInitScript((id) => sessionStorage.setItem("m7_6_blast_rid", id), rid);
  await page.route("**/api/blast/results/**", async (route) => {
    const cached = new URL(route.request().url()).searchParams.get("cached") === "1";
    await route.fulfill(cached
      ? { status: 404, contentType: "application/json", body: JSON.stringify({ error: "No cached result." }) }
      : { status: 200, contentType: "application/json", body: JSON.stringify(RESULTS_ENVELOPE_FIXTURE) });
  });
  await page.route("**/api/blast/status/**", async (route) => {
    statuses.push(Date.now());
    if (statuses.length === 1) {
      await route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ state: "queued", status: "queued", message: "NCBI reports the search is queued.", terminal: false, retryable: false }) });
    } else {
      await route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ state: "complete", status: "complete", terminal: true, retryable: false }) });
    }
  });
  await page.goto(baseUrl + "/16s.html");
  await page.waitForFunction(() => document.getElementById("provider-status")?.textContent.includes("queued"));
  assert.equal(statuses.length, 1);

  await page.reload();
  await page.waitForSelector("#rid-view:not([hidden])");
  await page.clock.fastForward(55000);
  assert.equal(statuses.length, 1, "the reload must not reset the previous status check time");
  await page.clock.fastForward(5000);
  await page.waitForSelector("#results:not([hidden])");
  assert.equal(statuses.length, 2);
  await page.clock.fastForward(120000);
  assert.equal(statuses.length, 2, "the reloaded completed RID must not be checked again");
  await page.close();
});

test("(offline fixture) an unknown RID stops monitoring with the server's reason instead of retrying as an outage", async () => {
  const page = await context.newPage();
  await page.clock.install();
  let statuses = 0;
  await page.route("**/api/blast/results/**", (route) => route.fulfill({ status: 404,
    contentType: "application/json", body: JSON.stringify({ error: "No cached result." }) }));
  await page.route("**/api/blast/status/**", (route) => {
    statuses += 1;
    return route.fulfill({ status: 404, contentType: "application/json",
      body: JSON.stringify({ error: "Unknown request ID: MISTYPEDRID01." }) });
  });
  await page.goto(baseUrl + "/16s.html");
  await page.fill("#resume-rid", "MISTYPEDRID01");
  await page.click("#resume-rid-button");
  await page.waitForSelector("#flow-error:not([hidden])");
  assert.match(await page.locator("#flow-error").innerText(), /Unknown request ID/);
  assert.match(await page.locator("#provider-status").innerText(), /Monitoring stopped/);
  await page.clock.fastForward(300000);
  assert.equal(statuses, 1);
  await page.close();
});

test("(offline fixture) editing or reloading never loses the saved RID", async () => {
  const page = await context.newPage();
  await page.route("**/api/blast/results/**", (route) => route.fulfill({ status: 404,
    contentType: "application/json", body: JSON.stringify({ error: "No cached result." }) }));
  await page.route("**/api/blast/status/**", (route) => route.fulfill({ status: 200,
    contentType: "application/json", body: JSON.stringify({ state: "queued", status: "queued", terminal: false }) }));
  await page.goto(baseUrl + "/16s.html");
  await page.evaluate(() => sessionStorage.setItem("m7_6_blast_rid", "KEEPTHISRID01"));
  for (let round = 0; round < 2; round += 1) {
    await page.reload();
    await page.waitForSelector("#rid-view:not([hidden])");
    assert.match(await page.locator("#rid-view").innerText(), /KEEPTHISRID01/);
  }
  await page.fill("#fasta-text", ">edited\n" + "ACGT".repeat(200));
  await page.waitForSelector("#rid-view", { state: "hidden" });
  assert.equal(await page.evaluate(() => sessionStorage.getItem("m7_6_blast_rid")), "KEEPTHISRID01");
  await page.close();
});

test("(live path) real NCBI submission is opt-in and was not exercised here", (t) => {
  if (process.env.LIVE_NCBI !== "1" || !process.env.STAGING_URL) {
    t.skip("owner must set LIVE_NCBI=1 and STAGING_URL to authorise a real submission");
    return;
  }
  // This path is intentionally not implemented as part of the offline suite.
  // The owner reviews MOCK_NCBI on staging before allowing a live RID.
  assert.fail("Configure the live path only after the owner authorises real NCBI egress.");
});
