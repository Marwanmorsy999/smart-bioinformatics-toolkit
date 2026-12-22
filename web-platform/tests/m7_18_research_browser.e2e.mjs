// M7.18.1 REAL BROWSER E2E — local static server + intercepted API responses.
//
// IMPORTANT: every API response below is a TEST DOUBLE. It proves only that the
// page wiring works. It is NOT a real server result, NOT a real provider, and
// NOT evidence of genuine AI output, genuine authorization or genuine scientific
// data. No external host is contacted; the static files and the browser are
// local only. Classifications asserted here come from the labelled doubles.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
const PROJECT = "proj_aaaaaaaaaaaaaaaa";
const DATASET = "ds_aaaaaaaaaaaaaaaa";
const RUN = "job_a8817e35d7534d98";
const SCOPE_A = "scope_a_opaque_hash";
const SCOPE_B = "scope_b_opaque_hash";
const TEST = "TEST DOUBLE";

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json"
};

const server = createServer(async (request, response) => {
  try {
    const path = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname);
    const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
    const file = join(ROOT, safe === "/" ? "index.html" : safe);
    if (!file.startsWith(ROOT)) throw new Error("path escape");
    const body = await readFile(file);
    response.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("not found");
  }
});

await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
const external = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
page.on("request", (request) => {
  const host = new URL(request.url()).hostname;
  if (!["127.0.0.1", "localhost"].includes(host)) external.push(request.url());
});

function td(body, status = 200) {
  return { status, contentType: "application/json", body: JSON.stringify(body) };
}

// All mutable responses below are TEST DOUBLES, never real server facts.
function interpretBody(overrides = {}) {
  return {
    deterministic: true, run_id: RUN, status: "succeeded", access: "private_owner",
    evidence: [{ field: "asv.sample_count", value: 34, source: `${TEST} stored result` }],
    observations: [`${TEST}: 34 samples and 702 ASVs`], statistical_findings: [],
    interpretations: [`${TEST}: no test was run`], hypotheses: [],
    limitations: [`${TEST}: stored artifact only`],
    unavailable: [{ field: "statistical_significance", value: "not available", reason: `${TEST}: no p-value` }],
    answer_scope: `${TEST}: stored artifact only`, generated_at: "2026-11-29T00:00:00.000Z",
    ...overrides
  };
}
function planBody(overrides = {}) {
  return {
    deterministic: true,
    execution: { submitted: false, requires_approval: true, consent_required: false,
      approval_through: "existing plan approval UI", note: `${TEST}: plan only, nothing submitted` },
    objective: `${TEST}: plan proposal`,
    required_inputs: [`dataset:${DATASET}`], preconditions: ["TEST DOUBLE: approval required"],
    steps: [{ id: "step_1", tool_id: "sequence-stats.profile", why: `${TEST}: declared purpose`,
      params: { sequence_type: "dna" }, inputs: [`dataset:${DATASET}`],
      expected_outputs: ["validation", "statistics"], dependencies: [],
      availability: "local-only", available: true, external_egress: false, consent_required: false }],
    method_alternatives: [{ method: `${TEST}: descriptive alpha diversity`, difference: "within sample",
      when_to_use: "descriptive only" }],
    scientific_assumptions: ["TEST DOUBLE assumption"], limitations: [`${TEST}: nothing executed`],
    clarifying_questions: [], evidence_basis: { project_id: PROJECT, dataset_id: DATASET, catalog_version: "1.0.0-m7.4" },
    generated_at: "2026-11-29T00:00:00.000Z",
    ...overrides
  };
}
const doubles = {
  identity: td({ authenticated: true, account_scope: SCOPE_A, mode: "human_session",
    notice: `${TEST}: identity only` }),
  interpret: { status: 200, body: interpretBody() },
  plans: planBody()
};
const interpretCalls = [];

function setIdentity(scope, { mode = "human_session", authenticated = true } = {}) {
  doubles.identity = td({ authenticated, account_scope: scope, mode, notice: `${TEST}: identity only` });
}
function setInterpret(status, body) {
  doubles.interpret = { status, body };
}
async function ready() {
  await page.waitForFunction(() => document.getElementById("ra-identity-note")?.textContent.length > 20);
}
async function loadPage(query = "") {
  await page.goto(`${base}/research-assistant.html${query}`);
  await ready();
}

await page.route("**/api/**", async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  if (url.pathname === "/api/workspace/projects") {
    return route.fulfill(td({ projects: [{
      id: PROJECT, name: `${TEST}: Moving Pictures`, description: `${TEST}: gut and skin study`,
      scientific_objective: "TEST DOUBLE objective", status: "active", created_at: "2026-11-29T00:00:00.000Z",
      updated_at: null, dataset_count: 1, run_count: 1
    }], count: 1, execution_mode: "real" }));
  }
  if (url.pathname === "/api/assistant/identity") return route.fulfill(doubles.identity);
  if (url.pathname === "/api/assistant/status") {
    return route.fulfill(td({ available: false, reason: "no_enabled_llm_provider",
      notice: `${TEST}: AI chat is unavailable. No provider was contacted.` }));
  }
  if (url.pathname === "/api/assistant/context") {
    return route.fulfill(td({ access: "operator_token",
      project: { id: PROJECT, name: `${TEST}: Moving Pictures`, description: `${TEST}: gut and skin study`,
        scientific_objective: "TEST DOUBLE objective", status: "active", created_at: "2026-11-29T00:00:00.000Z",
        updated_at: null, dataset_count: 1, run_count: 1 },
      datasets: [{ id: DATASET, filename: `${TEST}-reads.fastq.gz`, file_format: "fastq",
        validation_state: "passed", size_bytes: 88 }],
      runs: [{ id: RUN, state: "succeeded", workflow_id: "16s-rrna-identification" }],
      provider: { available: false, reason: "no_enabled_llm_provider" },
      generated_at: "2026-11-29T00:00:00.000Z",
      notice: `${TEST}: deterministic context only; no model provider.` }));
  }
  if (url.pathname === "/api/assistant/questions") {
    const sent = request.postDataJSON();
    return route.fulfill(td({ deterministic: true, question_kind: "taxa_association",
      evidence: { from_project: [{ field: "project.name", value: `${TEST}: Moving Pictures`, source: "TEST DOUBLE" }],
        from_dataset: [{ field: "dataset.filename", value: `${TEST}-reads.fastq.gz`, source: "TEST DOUBLE" }] },
      wants: ["Investigate: TEST DOUBLE research intent"], missing_information: ["TEST DOUBLE: group labels missing"],
      clarifying_questions: ["TEST DOUBLE: which taxa?"], epistemic_note: `${TEST}: deterministic classification`,
      generated_at: "2026-11-29T00:00:00.000Z", question: sent.question }));
  }
  if (url.pathname === "/api/assistant/plans") return route.fulfill(td(doubles.plans));
  if (url.pathname === "/api/assistant/interpret") {
    interpretCalls.push(request.postDataJSON()); // TEST DOUBLE call log
    return route.fulfill(td(doubles.interpret.body, doubles.interpret.status));
  }
  return route.fulfill(td({ error: `${TEST}: unexpected API path ${url.pathname}` }, 404));
});

try {
  // ---------------------------------------------------------------- URL trigger
  interpretCalls.length = 0;
  await loadPage(`?project=${PROJECT}&run_id=${RUN}`);
  assert.equal(interpretCalls.length, 0, "?run_id alone must not call /interpret");
  assert.equal(await page.locator("#ra-referenced-result").isVisible(), true);
  assert.match(await page.locator("#ra-referenced-id").innerText(), new RegExp(RUN));
  assert.match(await page.locator("#ra-referenced-note").innerText(), /No request has been made/i);
  assert.equal(await page.locator("#ra-run-badge").isVisible(), false);
  assert.equal((await page.locator("#ra-message-list").innerText()).includes("34 samples and 702 ASVs"), false);

  // Honest provider state, authored project and scoped identity note.
  assert.match(await page.locator("#ra-provider-title").innerText(), /Model unavailable/i);
  assert.equal(await page.locator("#ra-model-input").isDisabled(), true);
  assert.equal(await page.locator("#ra-send-model").isDisabled(), true);
  assert.match(await page.locator("#ra-composer-help").innerText(), /Model provider is unavailable/i);
  assert.match(await page.locator("#ra-active-name").innerText(), /TEST DOUBLE: Moving Pictures/);
  assert.match(await page.locator("#ra-active-description").innerText(), /TEST DOUBLE/);
  assert.match(await page.locator("#ra-active-meta").innerText(), /operator_token/);
  assert.match(await page.locator("#ra-identity-note").innerText(), /Signed-in researcher/i);
  assert.match(await page.locator("#ra-identity-note").innerText(), /browser-local only for this account scope/i);
  assert.match(await page.locator("#ra-identity-note").innerText(), /not server-persisted/i);

  // #ask focuses/scrolls the ask area and prepares the run id, but submits nothing.
  interpretCalls.length = 0;
  await loadPage(`?run_id=${RUN}#ask`);
  assert.equal(interpretCalls.length, 0, "#ask must not call /interpret");
  const focused = await page.evaluate(() => ({
    active: document.activeElement?.id,
    inAsk: document.getElementById("ask")?.contains(document.activeElement),
    runValue: document.getElementById("ra-run-id")?.value
  }));
  assert.equal(focused.active, "ra-run-id");
  assert.equal(focused.inAsk, true);
  assert.equal(focused.runValue, RUN);
  await page.locator("#ra-referenced-ask").click();
  assert.equal(interpretCalls.length, 0, "ask-about-result button must not call /interpret");

  // Bogus ids and extra/owner parameters never bypass the explicit click.
  for (const bad of ["run_aaaaaaaaaaaaaaaa", "job_zzzzzzzzzzzzzzzz", "bogus"]) {
    interpretCalls.length = 0;
    await loadPage(`?run_id=${bad}&owner=researcher_b&project=${PROJECT}`);
    assert.equal(interpretCalls.length, 0, `invalid ${bad} must not call /interpret`);
    assert.match(await page.locator("#ra-referenced-note").innerText(), /invalid run id/i);
    assert.equal(await page.locator("#ra-referenced-explain").isVisible(), false);
  }

  // -------------------------------------------- explicit, server-derived result
  interpretCalls.length = 0;
  setIdentity(SCOPE_A);
  setInterpret(200, interpretBody()); // TEST DOUBLE: private_owner
  await loadPage(`?project=${PROJECT}&run_id=${RUN}`);
  await page.locator("#ra-referenced-explain").click();
  await page.waitForFunction(() => document.getElementById("ra-message-list")
    ?.textContent.includes("34 samples and 702 ASVs"));
  assert.equal(interpretCalls.length, 1, "explicit button must call /interpret exactly once");
  assert.equal(interpretCalls[0].run_id, RUN);
  const privateChip = "Private result · accessible to signed-in owner";
  assert.ok((await page.locator("#ra-message-list").innerText()).includes(privateChip));
  assert.equal(await page.locator("#ra-run-badge").isVisible(), true);
  assert.equal(await page.locator("#ra-run-badge").innerText(), privateChip);
  assert.match(await page.locator("#ra-message-list").innerText(), /TEST DOUBLE: stored artifact only/i);
  assert.equal((await page.locator("#ra-message-list").innerText()).includes("public/reference stored result"), false);
  const studio = page.locator("a[href^='microbiome-studio.html?run_id=']");
  assert.equal(await studio.count(), 1);
  assert.match(await studio.innerText(), /Open result in Results Studio/);
  assert.match(await page.locator("#ra-message-list").innerText(), /M7\.17 branch page/);

  // ------------------------------------- truthful classification chips (doubles)
  const scenarios = [
    { name: "public_demo", status: 200,
      body: interpretBody({ access: "public_demo" }),
      chip: "Explicit public demonstration result", badge: true, science: true },
    { name: "401", status: 401, body: { error: `${TEST}: sign in required`, code: "unauthorized" },
      chip: "Access denied · sign in required", badge: false, science: false },
    { name: "403", status: 403, body: { error: `${TEST}: not owner`, code: "forbidden" },
      chip: "Access denied", badge: false, science: false },
    { name: "404", status: 404, body: { error: `${TEST}: missing`, code: "not_found" },
      chip: "Result not found", badge: false, science: false },
    { name: "503", status: 503, body: { error: `${TEST}: unavailable`, code: "db_unavailable" },
      chip: "Result unavailable", badge: false, science: false },
    { name: "not_available", status: 200,
      body: interpretBody({ status: "not_available", access: "private_owner",
        evidence: [], observations: [], interpretations: [] }),
      chip: "Result unavailable / not available", badge: false, science: false }
  ];
  for (const scenario of scenarios) {
    setIdentity(SCOPE_A);
    setInterpret(scenario.status, scenario.body); // TEST DOUBLE, no authorization claim
    await loadPage(`?project=${PROJECT}`);
    await page.locator("#ra-new-conversation").click(); // fresh timeline per TEST DOUBLE
    await page.locator("#ra-run-id").fill(RUN);
    await page.locator("#ra-explain-result").click();
    await page.waitForFunction((chip) => document.getElementById("ra-message-list")?.textContent.includes(chip),
      scenario.chip);
    assert.equal(await page.locator("#ra-run-badge").isVisible(), scenario.badge, `${scenario.name} badge`);
    if (!scenario.badge) {
      assert.ok(await page.locator("#ra-run-badge").getAttribute("hidden") !== null);
      assert.ok(await page.locator("#ra-message-list .ra-chip.no").count() > 0, `${scenario.name} denied chip tone`);
    }
    const text = await page.locator("#ra-message-list").innerText();
    assert.equal(text.includes("34 samples and 702 ASVs"), scenario.science, `${scenario.name} scientific fields`);
    assert.equal(text.includes("public/reference stored result"), false);
  }

  // Verbatim q-value / adjusted p-value labels from a TEST DOUBLE payload.
  setInterpret(200, interpretBody({ statistical_findings: [
    { field: "p", label: "q-value", value: "0.021", source: `${TEST} source` },
    { field: "q", label: "adjusted p-value", value: "0.043", source: `${TEST} source` }
  ] }));
  await loadPage(`?project=${PROJECT}`);
  await page.locator("#ra-run-id").fill(RUN);
  await page.locator("#ra-explain-result").click();
  await page.waitForFunction(() => document.getElementById("ra-message-list")
    ?.textContent.includes("adjusted p-value: 0.043"));
  const findingsText = await page.locator("#ra-message-list").innerText();
  assert.match(findingsText, /q-value:\s*0\.021/);
  assert.match(findingsText, /adjusted p-value:\s*0\.043/);
  assert.equal(/^\s*p-value:/m.test(findingsText), false, "labels must not be collapsed to a generic p-value");

  // ------------------------------------- account-scoped localStorage (doubles)
  setIdentity(SCOPE_A);
  setInterpret(200, interpretBody());
  await loadPage(`?project=${PROJECT}`);
  await page.locator("#ra-new-conversation").click();
  const keyA = `m718.researchAssistant.conversations.v2.scope_${SCOPE_A}`;
  assert.equal(await page.evaluate((key) => localStorage.getItem(key) !== null, keyA), true);
  assert.equal(await page.evaluate(() => localStorage.getItem("m718.researchAssistant.conversations.v1")), null);

  // Explicit logout event (TEST DOUBLE event, not a real sign-out) deletes the
  // old scope key and hides the conversations immediately.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("m718:account-change", {
    detail: { accountScope: null, reason: "logout" }
  })));
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), keyA), null);
  assert.match(await page.locator("#ra-identity-note").innerText(), /Signed out/i);
  assert.equal(await page.locator("#ra-conversation-list li").count(), 0);

  // A different server-reported scope loads a different bucket; the old one
  // stays hidden and is not written to.
  setIdentity(SCOPE_B);
  await loadPage(`?project=${PROJECT}`);
  await page.locator("#ra-new-conversation").click();
  const keyB = `m718.researchAssistant.conversations.v2.scope_${SCOPE_B}`;
  assert.equal(await page.evaluate((key) => localStorage.getItem(key) !== null, keyB), true);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), keyA), null);

  // ------------------------------------------- deterministic actions / timeline
  await page.locator("button[data-action='understand']").first().click();
  await page.waitForFunction(() => document.getElementById("ra-message-list")
    ?.textContent.includes("Question brief"));
  assert.match(await page.locator("#ra-message-list").innerText(), /TEST DOUBLE research intent/);
  assert.match(await page.locator("#ra-message-list").innerText(), /TEST DOUBLE.*reads\.fastq\.gz/);
  assert.match(await page.locator("button[data-action='understand']").first().innerText(),
    /taxa–variable association \(blocked plan\)/i);

  // A blocked plan double shows its status and clarifying questions honestly.
  // (The interpret double is left in place; the plan double is fixed above.)
  await page.locator("#ra-plan-question").fill("Profile the TEST DOUBLE FASTA");
  await page.locator("#ra-draft-plan").click();
  await page.waitForFunction(() => document.getElementById("ra-message-list")
    ?.textContent.includes("Analysis plan proposal"));
  const planText = await page.locator("#ra-message-list").innerText();
  assert.match(planText, /sequence-stats\.profile/);
  assert.match(planText, /not submitted . approval required/i);
  assert.match(planText, /availability: local-only/);
  assert.match(planText, /nothing submitted/i);
  assert.match(await page.locator(".ra-message-label").first().innerText(), /Researcher/i);

  // Blocked plan TEST DOUBLE: status and clarifying questions shown truthfully.
  doubles.plans = planBody({ status: "blocked", steps: [],
    clarifying_questions: [`${TEST}: which recorded variables define the groups?`] });
  await page.locator("#ra-plan-question").fill("Association with missing group labels");
  await page.locator("#ra-draft-plan").click();
  await page.waitForFunction(() => document.getElementById("ra-message-list")
    ?.textContent.includes("plan status: blocked"));
  const blockedText = await page.locator("#ra-message-list").innerText();
  assert.match(blockedText, /No analysis was submitted and no findings exist/i);
  assert.match(blockedText, /which recorded variables define the groups\?/i);
  assert.match(blockedText, /No executable step was proposed/i);

  // Conversations: rename, search, continue, persistence across reload, delete.
  await page.locator("#ra-new-conversation").click();
  await page.locator("#ra-conversation-list .ra-conversation-tools button").first().click();
  const renameInput = page.locator("#ra-conversation-list input[type='text']");
  await renameInput.fill("M7.18 review");
  await page.getByRole("button", { name: "Save" }).click();
  assert.match(await page.locator("#ra-conversation-list").innerText(), /M7\.18 review/);
  assert.match(await page.locator("#ra-conversation-list").innerText(), /browser-local/);
  await page.locator("#ra-conversation-search").fill("M7.18 review");
  assert.equal(await page.locator("#ra-conversation-item, #ra-conversation-list li").count(), 1);
  await page.locator("#ra-conversation-search").fill("");
  await page.reload();
  await ready();
  await page.waitForFunction(() => document.getElementById("ra-conversation-list")
    ?.textContent.includes("M7.18 review"));
  assert.match(await page.locator("#ra-current-conversation").innerText(), /browser-local only/i);

  const rows = page.locator("#ra-conversation-list li");
  const before = await rows.count();
  const target = page.locator("#ra-conversation-list li", { hasText: "M7.18 review" });
  await target.getByRole("button", { name: /Delete conversation/ }).click();
  assert.match(await target.innerText(), /Confirm delete/);
  await target.getByRole("button", { name: /Delete conversation/ }).click();
  assert.equal(await page.locator("#ra-conversation-list li").count(), before - 1);

  // Responsive layout and an operating sidebar at both widths.
  for (const width of [980, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `horizontal overflow ${overflow}px at ${width}px`);
    assert.equal(await page.locator("#ra-sidebar-toggle").isVisible(), true);
    if (await page.locator("#ra-sidebar-toggle").getAttribute("aria-expanded") !== "true") {
      await page.locator("#ra-sidebar-toggle").click();
    }
    assert.equal(await page.locator("#ra-sidebar").isVisible(), true);
  }

  // The 401/403/404/503 TEST DOUBLES above deliberately produce browser
  // "Failed to load resource" console messages; those are expected.
  const unexpectedErrors = errors.filter((message) =>
    !/Failed to load resource: the server responded with a status of (401|403|404|503)/.test(message));
  assert.deepEqual(unexpectedErrors, [], `browser errors: ${unexpectedErrors.join(" | ")}`);
  assert.deepEqual(external, [], `external requests: ${external.join(" | ")}`);
  console.log("PASS M7.18.1 browser E2E — TEST DOUBLE API responses only; no real provider, "
    + "no genuine result, no real authorization proof, no external host.");
} finally {
  await context.close();
  await browser.close();
  await new Promise((done) => server.close(done));
}
