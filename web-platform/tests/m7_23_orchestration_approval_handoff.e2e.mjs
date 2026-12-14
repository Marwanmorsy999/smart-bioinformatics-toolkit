// M7.23 REAL BROWSER E2E for the Research Assistant -> AI Workspace handoff.
//
// All API responses are explicit TEST DOUBLES. This proves local page wiring,
// query-string minimization, authenticated-route invocation and click/consent
// gating only. It is not live authorization, provider, or scientific evidence.
// No external host is contacted and no real approval/job is submitted.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
const PROJECT = "proj_aaaaaaaaaaaaaaaa";
const DATASET = "ds_aaaaaaaaaaaaaaaa";
const PLAN = "plan_1111111111111111";
const EGRESS_PLAN = "plan_2222222222222222";
const REQUEST = "req_aaaaaaaaaaaaaaaa";
const SCOPE = "scope_a_opaque_hash";
const TEST = "TEST DOUBLE";
const calls = [];
const externalRequests = [];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json"
};

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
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
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error" && !/favicon\.ico/.test(message.text())) errors.push(message.text());
});
page.on("request", (request) => {
  const host = new URL(request.url()).hostname;
  if (!["127.0.0.1", "localhost"].includes(host)) externalRequests.push(request.url());
});

function td(body, status = 200) {
  return { status, contentType: "application/json", body: JSON.stringify(body) };
}

function canonicalPlan(planId, egress = false) {
  return {
    plan_id: planId,
    request_id: REQUEST,
    domain: egress ? "microbiome-16s" : "sequence-analysis",
    intent: egress ? "identify_taxa" : "validate_and_profile",
    confidence: 0.8,
    created_at: "2026-12-14T20:00:00.000Z",
    steps: [{
      id: "step_1",
      tool_id: egress ? "ncbi.blastn" : "sequence-stats.profile",
      backend: "local-python",
      params: egress ? { database: "rRNA_typestrains/16S_ribosomal_RNA", program: "blastn" } : { sequence_type: "dna" },
      inputs: ["dataset:" + DATASET],
      external_egress: egress,
      consent_required: egress,
      estimated_seconds: egress ? 60 : 5
    }],
    external_services: [],
    consents_required: egress ? ["NCBI BLAST: 16S rRNA"] : [],
    limitations: ["TEST DOUBLE: no external or scientific work was executed."],
    fasta_preflight: { valid: true, records: 1 }
  };
}

const approvalRequests = [];
const orchestrationRequests = [];
await page.route("**/api/**", async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const path = url.pathname;
  calls.push({ method, path });
  if (path === "/api/assistant/identity" && method === "GET") {
    return route.fulfill(td({
      authenticated: true,
      account_scope: SCOPE,
      mode: "human_session",
      notice: TEST + ": authenticated UI fixture only"
    }));
  }
  if (path === "/api/assistant/status" && method === "GET") {
    return route.fulfill(td({ available: false, reason: "no_enabled_llm_provider", notice: TEST + ": no model call" }));
  }
  if (path === "/api/assistant/orchestration/status" && method === "GET") {
    return route.fulfill(td({ available: false, reason: "no_enabled_llm_provider", notice: TEST + ": no model call" }));
  }
  if (path === "/api/workspace/projects" && method === "GET") {
    return route.fulfill(td({
      projects: [{
        id: PROJECT, name: TEST + ": Handoff Project", description: TEST + ": local fixture",
        scientific_objective: "Test the approval handoff", status: "active",
        created_at: "2026-12-14T20:00:00.000Z", updated_at: null,
        dataset_count: 1, run_count: 0
      }],
      count: 1,
      execution_mode: "real"
    }));
  }
  if (path === "/api/assistant/context" && method === "GET") {
    return route.fulfill(td({
      access: "private_owner",
      project: {
        id: PROJECT, name: TEST + ": Handoff Project", description: TEST + ": local fixture",
        scientific_objective: "Test the approval handoff", status: "active",
        dataset_count: 1, run_count: 0
      },
      datasets: [{
        id: DATASET, filename: TEST + "-sequences.fasta", file_format: "fasta",
        validation_state: "passed", size_bytes: 14, fasta_text_present: true,
        is_demo: false
      }],
      runs: [],
      provider: { available: false, reason: "no_enabled_llm_provider" },
      notice: TEST + ": metadata fixture; FASTA bytes are never sent to this page"
    }));
  }
  if (path === "/api/tools/catalog" && method === "GET") {
    return route.fulfill(td({ version: "TEST", tools: [], count: 0 }));
  }
  if (path === "/api/assistant/orchestration/reason" && method === "POST") {
    const body = request.postDataJSON();
    orchestrationRequests.push(body);
    assert.deepEqual(Object.keys(body).sort(), ["dataset", "project", "question"]);
    assert.equal(JSON.stringify(body).includes(">secret"), false);
    return route.fulfill(td({
      available: true,
      generated: {
        by: "model",
        provider: "test-double",
        model: "test-model",
        evidence_status: "unverified",
        explanation: TEST + ": model wording is not a measurement",
        test_double: true,
        label: TEST
      },
      app_state: {
        plan: {
          status: "proposed",
          question_kind: "sequence_profile",
          steps: [{
            id: "orch_step_1",
            tool_id: "sequence-stats.profile",
            status: "proposed",
            catalog_availability: "available",
            params: { sequence_type: "dna" },
            expected_outputs: ["validation", "statistics"],
            dependencies: [],
            limitations: [],
            missing_prerequisites: [],
            executable: false,
            external_egress: false,
            consent_required: false
          }],
          required_inputs: [],
          limitations: ["TEST DOUBLE only"],
          execution: {
            submitted: false,
            requires_approval: true,
            approval_available: true,
            notice: "Nothing was submitted, approved or executed."
          }
        },
        context: { project: { id: PROJECT, name: TEST + ": Handoff Project" }, datasets: [], runs: [] },
        context_sources: ["/api/assistant/context", "/api/tools/catalog"],
        validation: { valid: true, rejected_tools: [], rejected_params: [], rejected_sources: [] }
      },
      plan: canonicalPlan(PLAN, false),
      approval: {
        available: true,
        status: "pending_user_approval",
        plan_id: PLAN,
        retrieval_endpoint: "/api/ai/plans/" + PLAN,
        approval_endpoint: "/api/ai/plans/" + PLAN + "/approve",
        notice: TEST + ": saved for review; no job or consent"
      }
    }));
  }
  if (path === "/api/ai/backend" && method === "GET") {
    return route.fulfill(td({
      execution_mode: "real",
      agent_status: "not_connected",
      heavy_analyses_available: false,
      agent_observation_basis: TEST + ": offline browser fixture"
    }));
  }
  if (path === "/api/ai/plans/" + PLAN && method === "GET") {
    return route.fulfill(td(canonicalPlan(PLAN, false)));
  }
  if (path === "/api/ai/plans/" + EGRESS_PLAN && method === "GET") {
    return route.fulfill(td(canonicalPlan(EGRESS_PLAN, true)));
  }
  if ((path === "/api/ai/plans/" + PLAN + "/approve" || path === "/api/ai/plans/" + EGRESS_PLAN + "/approve")
      && method === "POST") {
    approvalRequests.push({ path, body: request.postDataJSON() });
    return route.fulfill(td({ job_ids: [], skipped: [{ step_id: "step_1", reason: "TEST_DOUBLE_no_execution" }], execution_mode: "real" }));
  }
  return route.fulfill(td({ error: TEST + ": unexpected API request " + method + " " + path }, 404));
});

try {
  // Research Assistant loads one owner-scoped project and dataset from TEST DOUBLES.
  await page.goto(base + "/research-assistant.html?project=" + PROJECT);
  await page.waitForFunction(() => {
    const select = document.getElementById("ra-plan-dataset");
    return select && select.value === "ds_aaaaaaaaaaaaaaaa" && !document.getElementById("ra-orch-run")?.disabled;
  });

  await page.locator(".ra-advanced-planner > summary").click();
  await page.locator("#ra-orch-question").fill("Profile this FASTA with local statistics");
  await page.locator("#ra-orch-run").click();
  await page.waitForFunction(() => !document.getElementById("ra-orch-output")?.hidden, null, { timeout: 8000 }).catch(() => null);
  const firstHandoffDiagnostics = await page.evaluate(() => ({
    error: document.getElementById("ra-error")?.textContent ?? "",
    outputHidden: document.getElementById("ra-orch-output")?.hidden ?? null,
    appText: document.getElementById("ra-orch-app")?.innerText ?? "",
    buttonDisabled: document.getElementById("ra-orch-run")?.disabled ?? null,
    question: document.getElementById("ra-orch-question")?.value ?? ""
  }));
  const firstHandoffLinkCount = await page.locator("#ra-orch-app a[href*=\"plan_id=\"]").count();
  assert.equal(firstHandoffLinkCount, 1, JSON.stringify({
    diagnostics: firstHandoffDiagnostics,
    orchestrationRequests,
    apiCalls: calls.filter((call) => call.path.includes("orchestration") || call.path.includes("assistant/context"))
  }));
  assert.equal(orchestrationRequests.length, 1);
  assert.equal(orchestrationRequests[0].project, PROJECT);
  assert.equal(orchestrationRequests[0].dataset, DATASET);
  assert.equal(JSON.stringify(orchestrationRequests[0]).includes("fasta_text"), false);
  assert.equal(JSON.stringify(orchestrationRequests[0]).includes(">secret"), false);

  const handoff = page.locator("#ra-orch-app a[href*='plan_id=']");
  assert.equal(await handoff.innerText(), "Review saved plan in AI Workspace");
  const href = await handoff.getAttribute("href");
  assert.equal(href, "ai.html?plan_id=" + PLAN + "#plan-panel");
  assert.match(await page.locator("#ra-orch-app").innerText(), /no job or consent was created/i);

  // Clicking the handoff loads the exact owner-scoped plan via the existing GET route.
  await handoff.click();
  await page.waitForURL("**/ai.html?plan_id=" + PLAN + "#plan-panel");
  await page.waitForFunction(() => !document.getElementById("plan-panel")?.hidden);
  assert.match(await page.locator("#plan-meta").innerText(), /Preflight: 1 record/);
  assert.match(await page.locator("#plan-steps").innerText(), /sequence-stats\.profile/);
  assert.equal(new URL(page.url()).searchParams.get("plan_id"), PLAN);
  assert.equal(new URL(page.url()).searchParams.size, 1);
  assert.equal(approvalRequests.length, 0, "opening a plan must never auto-approve or create jobs");

  // No-egress plan: the approval POST occurs only after the researcher clicks.
  await page.locator("#approve-plan").click();
  await page.waitForFunction(() => document.getElementById("status-line")?.textContent.includes("No jobs were created"));
  assert.equal(approvalRequests.length, 1);
  assert.equal(approvalRequests[0].path, "/api/ai/plans/" + PLAN + "/approve");
  assert.deepEqual(approvalRequests[0].body.approvals, [{
    step_id: "step_1", approved: true, consent_granted: true
  }]);

  // External-egress plan: no approval POST is possible until the separate consent box is checked.
  await page.goto(base + "/ai.html?plan_id=" + EGRESS_PLAN + "#plan-panel");
  await page.waitForFunction(() => !document.getElementById("plan-panel")?.hidden);
  assert.equal(await page.locator("#consent-box").isVisible(), true);
  assert.equal(await page.locator("#consent-check").isChecked(), false);
  await page.locator("#approve-plan").click();
  assert.match(await page.locator("#input-error").innerText(), /Consent is required/);
  assert.equal(approvalRequests.length, 1, "missing consent must block the approval request");
  await page.locator("#consent-check").check();
  await page.locator("#approve-plan").click();
  await page.waitForFunction(() => document.getElementById("status-line")?.textContent.includes("No jobs were created"));
  assert.equal(approvalRequests.length, 2);
  assert.deepEqual(approvalRequests[1].body.approvals, [{
    step_id: "step_1", approved: true, consent_granted: true
  }]);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  console.log("M7.23 Research Assistant -> saved plan -> AI Workspace -> explicit approval/consent: PASS (test doubles only)");
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
}
