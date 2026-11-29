// M7.18 REAL BROWSER E2E — local static server + intercepted API responses.
//
// IMPORTANT: every API response below is a TEST DOUBLE. It proves only that the
// page wiring works. It is NOT a real server result, NOT a real provider, and
// NOT evidence of genuine AI output or genuine scientific data. No external
// host is contacted; the static files and the browser are local only.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
const PROJECT = "proj_aaaaaaaaaaaaaaaa";
const DATASET = "ds_aaaaaaaaaaaaaaaa";
const RUN = "job_a8817e35d7534d98";
const TEST = "TEST DOUBLE";

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json"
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
  if (url.pathname === "/api/assistant/plans") {
    return route.fulfill(td({ deterministic: true,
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
      generated_at: "2026-11-29T00:00:00.000Z" }));
  }
  if (url.pathname === "/api/assistant/interpret") {
    return route.fulfill(td({ deterministic: true, run_id: RUN, status: "succeeded",
      evidence: [{ field: "asv.sample_count", value: 34, source: `${TEST} stored result` }],
      observations: [`${TEST}: 34 samples and 702 ASVs`], statistical_findings: [],
      interpretations: [`${TEST}: no test was run`], hypotheses: [],
      limitations: [`${TEST}: stored artifact only`],
      unavailable: [{ field: "statistical_significance", value: "not available", reason: `${TEST}: no p-value` }],
      answer_scope: `${TEST}: stored artifact only`, generated_at: "2026-11-29T00:00:00.000Z" }));
  }
  return route.fulfill(td({ error: `${TEST}: unexpected API path ${url.pathname}` }, 404));
});

try {
  await page.goto(`${base}/research-assistant.html?project=${PROJECT}&run_id=${RUN}`);
  await page.waitForFunction(() => document.getElementById("ra-active-name")?.textContent.includes("TEST DOUBLE"));

  // Honest provider state and disabled composer.
  assert.match(await page.locator("#ra-provider-title").innerText(), /no authorized model provider/i);
  assert.equal(await page.locator("#ra-model-input").isDisabled(), true);
  assert.equal(await page.locator("#ra-send-model").isDisabled(), true);
  assert.match(await page.locator("#ra-composer-help").innerText(), /No answer is generated/i);

  // Active project stays visible; result is labelled a stored artifact.
  assert.match(await page.locator("#ra-active-name").innerText(), /TEST DOUBLE: Moving Pictures/);
  assert.match(await page.locator("#ra-active-description").innerText(), /TEST DOUBLE/);
  assert.match(await page.locator("#ra-active-meta").innerText(), /operator_token/);
  assert.equal(await page.locator("#ra-run-badge").isVisible(), true);
  await page.waitForFunction(() => document.getElementById("ra-message-list")?.textContent.includes("34 samples and 702 ASVs"));
  assert.match(await page.locator("#ra-message-list").innerText(), /TEST DOUBLE: stored artifact only/i);
  const studio = page.locator("a[href^='microbiome-studio.html?run_id=']");
  assert.equal(await studio.count(), 1);
  assert.match(await studio.innerText(), /Open result in Results Studio/);
  assert.match(await page.locator("#ra-message-list").innerText(), /M7\.17 branch page/);

  // Suggested prompt triggers the deterministic question endpoint directly.
  await page.locator("button[data-action='understand']").first().click();
  await page.waitForFunction(() => document.getElementById("ra-message-list")?.textContent.includes("Question brief"));
  assert.match(await page.locator("#ra-message-list").innerText(), /TEST DOUBLE research intent/);
  assert.match(await page.locator("#ra-message-list").innerText(), /TEST DOUBLE.*reads\.fastq\.gz/);

  // Plan action renders tool availability and an unsubmitted approval state.
  await page.locator("#ra-plan-question").fill("Profile the TEST DOUBLE FASTA");
  await page.locator("#ra-draft-plan").click();
  await page.waitForFunction(() => document.getElementById("ra-message-list")?.textContent.includes("Analysis plan proposal"));
  const planText = await page.locator("#ra-message-list").innerText();
  assert.match(planText, /sequence-stats\.profile/);
  assert.match(planText, /not submitted . approval required/i);
  assert.match(planText, /availability: local-only/);
  assert.match(planText, /nothing submitted/i);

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
  await page.waitForFunction(() => document.getElementById("ra-conversation-list")?.textContent.includes("M7.18 review"));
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

  assert.deepEqual(errors, [], `browser errors: ${errors.join(" | ")}`);
  assert.deepEqual(external, [], `external requests: ${external.join(" | ")}`);
  console.log("PASS M7.18 browser E2E — TEST DOUBLE API responses only; no real provider, no genuine result, no external host.");
} finally {
  await context.close();
  await browser.close();
  await new Promise((done) => server.close(done));
}
