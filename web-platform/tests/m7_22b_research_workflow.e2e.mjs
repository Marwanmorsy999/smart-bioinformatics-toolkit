// M7.22B END-TO-END BROWSER ACCEPTANCE — local runtime only.
//
// Runs the whole researcher journey against the REAL local Worker (Better Auth
// human sessions, owner-scoped D1) through the M7.16 QA evidence shim on 8740.
// The shim serves two GENUINE stored M7.14.3 snapshots for the labelled public
// demo run; everything else is the real Worker. No provider is contacted, no
// scientific job is submitted, no consent is granted, no credential is printed.
//
// Usage:  node web-platform/tests/m7_22b_research_workflow.e2e.mjs
//         (auto-starts wrangler dev + the shim when they are not already up)
// Output: evidence-m7-22b/*.png + *.assertions.json + results.json
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import { createFetch, handlers } from "../worker.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { humanSession, humanHeaders } from "./helpers/human-session.js";
import { TOKEN_A } from "./helpers/workspace.mjs";
import { ensureRuntime, REPO_ROOT, WEB_ROOT } from "./helpers/m722b-local-runtime.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(REPO_ROOT, "evidence-m7-22b");
const SNAPSHOT = JSON.parse(readFileSync(join(REPO_ROOT, "docs", "preview", "m715-result-snapshot.json"), "utf8"));
const RUN_ID = "job_a8817e35d7534d98";
const EXPECTED_SHA = "ba92b7020d63f5679c43c79832f9c6a2c244faed2b4ef824fdec746b06c0f697";
const PASSWORD = "ResearchPassw0rd!m716";
const STAMP = `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
const EMAIL_A = `m722b-a-${STAMP}@example.test`;
const EMAIL_B = `m722b-b-${STAMP}@example.test`;
const STEP_IDS = ["project", "dataset", "question", "plan", "review_approval", "execution", "results", "recovery"];
mkdirSync(OUT, { recursive: true });

// --------------------------------------------------------------- result log
const findings = [];
const scenarios = [];
function record(name, pass, detail) {
  findings.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` :: ${detail}`}`);
  return Boolean(pass);
}
function eq(name, actual, expected) {
  return record(name, JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)} | actual ${JSON.stringify(actual)}`);
}
function ok(name, condition, detail) { return record(name, condition, detail); }
async function scenario(id, title, fn) {
  const before = findings.length;
  const start = Date.now();
  try {
    await fn();
    const failed = findings.slice(before).filter((finding) => !finding.pass).length;
    scenarios.push({ id, title, assertions: findings.length - before, failed, duration_ms: Date.now() - start });
    console.log(`--- ${id} ${title}: ${failed === 0 ? "PASS" : "FAIL"} (${findings.length - before} assertions)`);
  } catch (error) {
    record(`${id}.fatal`, false, `${error?.message ?? error}\n${error?.stack ?? ""}`.slice(0, 1500));
    scenarios.push({ id, title, assertions: findings.length - before, failed: 1, duration_ms: Date.now() - start, aborted: true });
    console.log(`--- ${id} ${title}: ABORTED (${error?.message ?? error})`);
  }
}

// --------------------------------------------------------------- browser I/O
async function api(page, method, path, payload, extraHeaders = {}) {
  return page.evaluate(async ({ method, path, payload, extraHeaders }) => {
    const init = { method, credentials: "same-origin", headers: { ...extraHeaders } };
    if (payload !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(payload);
    }
    const response = await fetch(path, init);
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    const headers = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    return { status: response.status, body, text, headers };
  }, { method, path, payload, extraHeaders });
}

function observe(page) {
  const captured = { consoleErrors: [], pageErrors: [], failed: [], external: [], http4xx: [] };
  page.on("console", (message) => { if (message.type() === "error") captured.consoleErrors.push(message.text().slice(0, 300)); });
  page.on("pageerror", (error) => captured.pageErrors.push(error.message.slice(0, 300)));
  page.on("requestfailed", (request) => {
    if (request.failure()?.errorText === "net::ERR_ABORTED") return;
    captured.failed.push(`${request.url()} ${request.failure()?.errorText ?? ""}`);
  });
  page.on("request", (request) => {
    let host;
    try { host = new URL(request.url()).hostname; } catch { return; }
    if (!["127.0.0.1", "localhost"].includes(host)) captured.external.push(`${host} ${request.url()}`);
  });
  page.on("response", (response) => {
    if (response.status() >= 400) captured.http4xx.push(`${response.status()} ${response.url()}`);
  });
  return captured;
}

const escapeHtml = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function capture(label, page, assertions, { viewport = { width: 1440, height: 900 }, note = "" } = {}) {
  await page.setViewportSize(viewport);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const full = [...assertions, {
    name: "no_horizontal_overflow",
    expected: "<= 1px",
    actual: `${overflow}px at ${viewport.width}x${viewport.height}`,
    pass: overflow <= 1
  }];
  await page.screenshot({ path: join(OUT, `${label}.png`), fullPage: true });
  writeFileSync(join(OUT, `${label}.assertions.json`), JSON.stringify({
    label, viewport, note, captured_at: new Date().toISOString(), assertions: full
  }, null, 2));
  for (const assertion of full) record(`${label}: ${assertion.name}`, assertion.pass, assertion.actual);
  return full;
}

async function reportPage(context, label, title, data, assertions, { viewport } = {}) {
  const page = await context.newPage();
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
  <style>
  :root{color-scheme:light}*{box-sizing:border-box}body{margin:0;background:#0f172a;color:#e2e8f0;
  font:14px/1.55 ui-sans-serif,system-ui,Segoe UI,sans-serif;padding:24px}
  h1{font-size:22px;margin:0 0 6px}p.note{color:#94a3b8;margin:0 0 18px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px}
  .card{background:#1e293b;border:1px solid #334155;border-radius:10px;padding:14px;min-width:0}
  .card h2{font-size:14px;margin:0 0 8px;color:#7dd3fc;word-break:break-word}
  pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.45 ui-monospace,Consolas,monospace;color:#cbd5e1}
  .full{grid-column:1/-1}
  </style></head><body><h1>${escapeHtml(title)}</h1>
  <p class="note">Local acceptance evidence — values below are copied verbatim from real API responses captured by the M7.22B E2E suite.</p>
  <div class="grid">${Object.entries(data).map(([key, value]) => `<section class="card ${key === "workflow_dto" || key === "plan_json" || key === "recovery_snapshot" ? "full" : ""}">
  <h2>${escapeHtml(key)}</h2><pre>${escapeHtml(typeof value === "string" ? value : JSON.stringify(value, null, 2))}</pre></section>`).join("")}</div></body></html>`;
  await page.setContent(html, { waitUntil: "load" });
  await capture(label, page, assertions, { viewport, note: title });
  await page.close();
}

// ------------------------------------------------------------------ runtime
const runtime = await ensureRuntime();
const BASE = runtime.base;
console.log(`M7.22B runtime: base=${BASE} worker=${runtime.worker} started=${JSON.stringify(runtime.started)}`);

const browser = await chromium.launch({ headless: true });
const contextA = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, deviceScaleFactor: 1 });
const pageA = await contextA.newPage();
const obsA = observe(pageA);

let projectId = null;
let projectName = null;
let datasetId = null;
let datasetName = null;
let datasetDigest = null;
let runId = null;
let workflowWithProject = null;
let associationPlan = null;
let identificationPlan = null;
let reasonResponse = null;
let planResponse = null;
let questionResponse = null;
let interpretResponse = null;
let recoveryResponse = null;
let runsBefore = null;

try {
  // --------------------------------------------------- 1 / real sign-in (A)
  await scenario("S01", "real sign-up + session cookie + post-sign-out denial", async () => {
    await pageA.goto(`${BASE}/workspace.html`);
    await pageA.waitForSelector("#ws-session-identity");
    ok("S01.anonymous_banner", (await pageA.locator("#ws-session-identity").innerText()).includes("Not signed in"));
    await pageA.fill("#ws-auth-email", EMAIL_A);
    await pageA.fill("#ws-auth-name", "M7.22B Researcher A");
    await pageA.fill("#ws-auth-password", PASSWORD);
    await pageA.click("#ws-auth-signup");
    await pageA.waitForFunction((email) => document.getElementById("ws-session-identity").textContent.includes(email), EMAIL_A);
    ok("S01.session_label", (await pageA.locator("#ws-mode-label").innerText()).includes("server-verified researcher session"),
      await pageA.locator("#ws-mode-label").innerText());
    await pageA.reload();
    await pageA.waitForFunction((email) => document.getElementById("ws-session-identity").textContent.includes(email), EMAIL_A);
    const session = await api(pageA, "GET", "/api/auth/get-session");
    eq("S01.get_session_status", session.status, 200);
    ok("S01.session_email", JSON.stringify(session.body).includes(EMAIL_A), "server session payload contains the signed-in email");
    const dto = await api(pageA, "GET", "/api/workflow");
    eq("S01.workflow_with_session", dto.status, 200);
    eq("S01.workflow_access", dto.body?.access, "human_session");
  });

  // --------------------------- 2 / project creation, dataset, run, reopen
  await scenario("S02", "owner-scoped project creation + localStorage cleared + reopen", async () => {
    projectName = `M7.22B journey ${STAMP}`;
    await pageA.fill("#ws-project-name", projectName);
    await pageA.fill("#ws-project-description", "Real owner-scoped workflow acceptance");
    await pageA.fill("#ws-project-objective", "Compare body sites from genuine stored evidence");
    await pageA.click("#ws-project-create");
    await pageA.waitForSelector("#ws-project-list button");
    const button = pageA.locator("#ws-project-list button", { hasText: projectName });
    await button.click();
    await pageA.waitForSelector("#ws-detail:not([hidden])");
    projectId = await button.getAttribute("data-project");
    ok("S02.project_public_id", /^proj_[0-9a-f]{16}$/.test(projectId ?? ""), projectId);

    datasetName = `m722b-panel-${STAMP}.fastq.gz`;
    datasetDigest = createHash("sha256").update(`m722b-dataset-${STAMP}`).digest("hex");
    await pageA.fill("#ws-dataset-filename", datasetName);
    await pageA.fill("#ws-dataset-size", "4321");
    await pageA.fill("#ws-dataset-sha256", datasetDigest);
    await pageA.fill("#ws-dataset-format", "fastq");
    await pageA.fill("#ws-dataset-source", "metadata-import");
    await pageA.selectOption("#ws-dataset-validation", "warn");
    await pageA.click("#ws-dataset-register");
    await pageA.waitForFunction((name) => document.getElementById("ws-datasets").textContent.includes(name), datasetName);

    await pageA.locator('#ws-catalog button[data-workflow="16s-rrna-identification"]').click();
    await pageA.waitForFunction(() => document.getElementById("ws-runs").textContent.includes("draft"));
    const ownedDatasets = await api(pageA, "GET", `/api/workspace/projects/${projectId}/datasets`);
    const ownedRuns = await api(pageA, "GET", `/api/workspace/projects/${projectId}/runs`);
    eq("S02.datasets_api_status", ownedDatasets.status, 200);
    datasetId = ownedDatasets.body?.datasets?.[0]?.id ?? ownedDatasets.body?.dataset?.id;
    runId = ownedRuns.body?.runs?.[0]?.id ?? ownedRuns.body?.run?.id;
    runsBefore = ownedRuns.body?.runs?.length ?? -1;
    ok("S02.dataset_public_id", /^ds_[0-9a-f]{16}$/.test(datasetId ?? ""), datasetId);
    ok("S02.run_public_id", typeof runId === "string" && runId.length > 0, runId);
    ok("S02.draft_run_visible", (await pageA.locator("#ws-runs").innerText()).includes("draft"));

    await capture("02-workspace-project", pageA, [
      { name: "project_id", expected: projectId, actual: projectId, pass: /^proj_/.test(projectId ?? "") },
      { name: "dataset_filename_visible", expected: datasetName, actual: datasetName, pass: true },
      { name: "draft_run_visible", expected: true, actual: true, pass: true }
    ], { note: "Workspace UI after real owner-scoped writes" });

    await pageA.evaluate(() => { try { localStorage.removeItem("m74_workspace_local_v1"); } catch { /* ignored */ } });
    await pageA.reload();
    await pageA.waitForFunction((email) => document.getElementById("ws-session-identity").textContent.includes(email), EMAIL_A);
    await pageA.locator("#ws-project-list button", { hasText: projectName }).click();
    await pageA.waitForSelector("#ws-detail:not([hidden])");
    ok("S02.dataset_after_localstorage_clear", (await pageA.locator("#ws-datasets").innerText()).includes(datasetName));
    ok("S02.run_after_localstorage_clear", (await pageA.locator("#ws-runs").innerText()).includes("draft"));
    const reopened = await api(pageA, "GET", `/api/workspace/projects/${projectId}`);
    eq("S02.reopen_status", reopened.status, 200);
    eq("S02.reopen_project_id", reopened.body?.project?.id, projectId);
  });

  // ----------------------------------- 3 / real metadata, no fabricated pass
  await scenario("S03", "dataset validation_state copied verbatim; metadata_only", async () => {
    const response = await api(pageA, "GET", `/api/workflow?project=${projectId}&dataset=${datasetId}`);
    eq("S03.status", response.status, 200);
    workflowWithProject = response.body;
    const dataset = response.body?.datasets?.[0];
    eq("S03.validation_state_is_stored_warn", dataset?.validation_state, "warn");
    eq("S03.availability", dataset?.availability, "metadata_only");
    eq("S03.storage_policy", dataset?.storage_policy, "metadata-only");
    eq("S03.filename", dataset?.filename, datasetName);
    eq("S03.size_bytes", dataset?.size_bytes, 4321);
    ok("S03.no_sha256_in_dto", !response.text.includes(datasetDigest), "SHA-256 not present in workflow DTO");
    ok("S03.no_storage_ref_in_dto", !/r2:\/\/|storage_ref|fasta_text|ACGT/.test(response.text), "no storage reference or sequence bytes");
    const record = [
      { name: "validation_state", expected: "warn", actual: dataset?.validation_state, pass: dataset?.validation_state === "warn" },
      { name: "availability", expected: "metadata_only", actual: dataset?.availability, pass: dataset?.availability === "metadata_only" },
      { name: "size_bytes", expected: 4321, actual: dataset?.size_bytes, pass: dataset?.size_bytes === 4321 },
      { name: "sha_256_absent", expected: false, actual: response.text.includes(datasetDigest), pass: !response.text.includes(datasetDigest) }
    ];
    await reportPage(contextA, "03-workflow-dto", "M7.22B workflow DTO — owner-scoped journey state",
      { workflow_dto: response.body }, record);
  });

  // --------------------------------------------- 4 / project-aware question
  await scenario("S04", "question brief with real project evidence", async () => {
    const question = "Which taxa are associated with body site in this project?";
    const response = await api(pageA, "POST", "/api/assistant/questions", { question, project: projectId });
    eq("S04.status", response.status, 200);
    questionResponse = response.body;
    eq("S04.question_kind", questionResponse?.question_kind, "taxa_association");
    eq("S04.deterministic", questionResponse?.deterministic, true);
    const fromProject = questionResponse?.evidence?.from_project ?? [];
    ok("S04.evidence_project_id", fromProject.some((item) => item.field === "project.id" && item.value === projectId),
      JSON.stringify(fromProject.slice(0, 3)));
    ok("S04.evidence_project_name", fromProject.some((item) => item.field === "project.name" && item.value === projectName));
    ok("S04.evidence_source_owner_scoped", fromProject.every((item) => item.source === "owner-scoped project context"));
    ok("S04.missing_information", (questionResponse?.missing_information ?? []).length > 0);
  });

  // ------------------------------- 5 / reason 503 + deterministic plan truth
  await scenario("S05", "provider-disabled typed 503 with deterministic plan, no generated text", async () => {
    const question = "Which taxa are associated with body site in this project?";
    const reason = await api(pageA, "POST", "/api/assistant/orchestration/reason", {
      question, project: projectId, dataset: datasetId
    });
    reasonResponse = { status: reason.status, body: reason.body, headers: reason.headers };
    eq("S05.reason_status_503", reason.status, 503);
    eq("S05.reason_type", typeof reason.body?.type === "string" && reason.body.type.length > 0, true);
    eq("S05.reason_available_false", reason.body?.available, false);
    eq("S05.reason_generated_false", reason.body?.generated, false);
    eq("S05.reason_generated_section_null", reason.body?.generated_section, null);
    ok("S05.app_state_present", reason.body?.app_state && typeof reason.body.app_state === "object");
    ok("S05.no_model_text", !JSON.stringify(reason.body).includes("MODEL_ONLY_SENTINEL"));
    ok("S05.orchestration_error_header", typeof reason.headers["x-orchestration-error"] === "string",
      reason.headers["x-orchestration-error"]);

    const plan = await api(pageA, "POST", "/api/assistant/plans", { question, project: projectId, dataset: datasetId });
    eq("S05.plan_status", plan.status, 200);
    planResponse = plan.body;
    eq("S05.plan_deterministic", plan.body?.deterministic, true);
    eq("S05.plan_submitted_false", plan.body?.execution?.submitted, false);
    eq("S05.plan_requires_approval", plan.body?.execution?.requires_approval, true);
    ok("S05.plan_alternatives", (plan.body?.method_alternatives ?? []).length > 0);
    ok("S05.plan_has_no_generated_true", !/"generated"\s*:\s*true/.test(plan.text));

    await reportPage(contextA, "05-plan-orchestration", "M7.22B plan + orchestration (provider disabled)",
      {
        reason_status: reason.status,
        reason_type: reason.body?.type,
        reason_reason: reason.body?.reason,
        reason_generated: reason.body?.generated,
        app_state_keys: Object.keys(reason.body?.app_state ?? {}),
        plan_status: plan.body?.status,
        plan_execution: plan.body?.execution,
        plan_json: plan.body
      }, [
        { name: "reason_status", expected: 503, actual: reason.status, pass: reason.status === 503 },
        { name: "reason_generated", expected: false, actual: reason.body?.generated, pass: reason.body?.generated === false },
        { name: "plan_submitted", expected: false, actual: plan.body?.execution?.submitted, pass: plan.body?.execution?.submitted === false }
      ]);
  });

  // --------------------------------- 6 / association vs identification split
  await scenario("S06", "association blocked; identification BLAST consent-gated", async () => {
    const association = await api(pageA, "POST", "/api/assistant/plans", {
      question: "Which taxa are associated with body site in this project?", project: projectId, dataset: datasetId
    });
    associationPlan = association.body;
    eq("S06.association_status_blocked", associationPlan?.status, "blocked");
    eq("S06.association_kind", questionResponse?.question_kind, "taxa_association");
    ok("S06.no_blastn_step", !(associationPlan?.steps ?? []).some((step) => step.tool_id === "ncbi.blastn"));
    ok("S06.no_blastn_alternative", !(associationPlan?.method_alternatives ?? []).some((alt) => /blastn/i.test(alt.method)));
    ok("S06.association_requires_inputs", (associationPlan?.required_inputs ?? []).some((input) => /abundance table/i.test(input)));
    eq("S06.association_submitted_false", associationPlan?.execution?.submitted, false);

    const identification = await api(pageA, "POST", "/api/assistant/plans", {
      question: "Identify taxa with BLAST using this dataset", project: projectId, dataset: datasetId
    });
    eq("S06.identification_status", identification.status, 200);
    identificationPlan = identification.body;
    const blast = (identificationPlan?.steps ?? []).find((step) => step.tool_id === "ncbi.blastn");
    ok("S06.blast_step_present", Boolean(blast), JSON.stringify((identificationPlan?.steps ?? []).map((step) => step.tool_id)));
    eq("S06.blast_consent_required", blast?.consent_required, true);
    eq("S06.blast_external_egress", blast?.external_egress, true);
    eq("S06.identification_submitted_false", identificationPlan?.execution?.submitted, false);
    eq("S06.identification_consent_required", identificationPlan?.execution?.consent_required, true);
  });

  // ------------------------------ 7 / approval + consent boundary, no submit
  await scenario("S07", "approval and consent boundaries; no job created", async () => {
    const dto = workflowWithProject;
    eq("S07.approval_explicit_action", dto?.approval?.requires_explicit_action, true);
    eq("S07.review_step_state", dto?.steps?.[4]?.state, "requires_approval");
    eq("S07.review_step_requires_approval", dto?.steps?.[4]?.requires_approval, true);
    eq("S07.proposal_not_submitted", associationPlan?.execution?.submitted, false);
    ok("S07.reason_no_submission", /no text was generated/i.test(reasonResponse?.body?.notice ?? ""),
      reasonResponse?.body?.notice);

    const runsAfter = await api(pageA, "GET", `/api/workspace/projects/${projectId}/runs`);
    eq("S07.run_count_unchanged", runsAfter.body?.runs?.length, runsBefore);
    ok("S07.no_succeeded_run_created", !(runsAfter.body?.runs ?? []).some((run) => run.state === "succeeded"));

    const denied = await api(pageA, "POST", "/api/providers/consent", {
      provider: "galaxy", dataset_id: datasetId, granted: false
    });
    eq("S07.consent_denied_status", denied.status, 403);
    eq("S07.consent_denied_header", denied.headers["x-governor-reason"], "consent_denied");
    ok("S07.consent_not_granted", denied.body?.consent?.granted !== true, JSON.stringify(denied.body));

    const anonymousContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const anonymousPage = await anonymousContext.newPage();
    await anonymousPage.goto(`${BASE}/workspace.html`);
    const anon = await api(anonymousPage, "POST", "/api/providers/consent", {
      provider: "galaxy", dataset_id: datasetId, granted: true
    });
    eq("S07.consent_requires_human", anon.status, 401);
    ok("S07.consent_no_grant_anonymous", anon.body?.consent?.granted !== true);
    await anonymousContext.close();
  });

  // ------------------------------------ 8 / execution honestly unavailable
  await scenario("S08", "execution unavailable with real reason; no fake progress", async () => {
    const dto = await api(pageA, "GET", `/api/workflow?project=${projectId}`);
    eq("S08.execution_available", dto.body?.execution?.available, false);
    ok("S08.execution_reason", /no_enabled_execution_provider|dependencies_not_verified/.test(dto.body?.execution?.reason ?? ""),
      dto.body?.execution?.reason);
    eq("S08.execution_step_state", dto.body?.steps?.[5]?.state, "unavailable");
    eq("S08.execution_step_available", dto.body?.steps?.[5]?.available, false);
    eq("S08.providers_all_disabled", dto.body?.execution?.providers?.every((p) => p.enabled === false && p.available === false), true);
    // Honest negations ("no finished state") contain completion words, so test
    // the actual assertions rather than a naive keyword ban.
    ok("S08.no_job_submitted_notice", /No job is submitted/i.test(dto.body?.execution?.notice ?? ""),
      dto.body?.execution?.notice?.slice(0, 160));
    ok("S08.no_progress_notice", /no progress/i.test(dto.body?.execution?.notice ?? ""));
    ok("S08.no_progress_value", !/\b\d{1,3}%\s*(complete|progress)/i.test(dto.text));
    eq("S08.no_completed_run", (dto.body?.runs ?? []).some((run) => run.state === "succeeded"), false);
  });

  // ---------------------------- 9 / genuine Studio result via evidence shim
  await scenario("S09", "genuine demo result in Studio (34/702/134820/PC1 0.506)", async () => {
    const recStudio = observe(pageA);
    await pageA.goto(`${BASE}/microbiome-studio.html?run_id=${RUN_ID}`, { waitUntil: "networkidle", timeout: 60000 });
    await pageA.waitForFunction(() => document.getElementById("studio-status")?.textContent?.includes("Loaded genuine result"),
      null, { timeout: 30000 });
    const runline = await pageA.locator("#ov-runline").innerText();
    ok("S09.runline_run_id", runline.includes(RUN_ID), runline);
    ok("S09.runline_succeeded", /status succeeded/.test(runline), runline);
    ok("S09.runline_execution_real", /execution real/.test(runline), runline);
    ok("S09.public_demo_labelled", /public dataset|public demonstration/i.test(runline), runline);
    const samples = await pageA.locator("#sb-count").innerText();
    ok("S09.samples_34", samples.includes("Showing 34 of 34"), samples);
    const taxonomy = await pageA.locator("#tx-count").innerText();
    ok("S09.assignments_702", taxonomy.includes("702 assignment"), taxonomy);
    const svg = await pageA.locator("#bd-chart svg").evaluate((element) => element.textContent);
    ok("S09.pcoa_pc1_0506", svg.includes("PC1 (50.61%"), svg.slice(0, 120));
    ok("S09.pcoa_first_coordinate", svg.includes("PC1 -0.507929"));

    const evidence = await api(pageA, "GET", `/api/ai/workflows/microbiome/result?run_id=${RUN_ID}`);
    eq("S09.evidence_status", evidence.status, 200);
    eq("S09.evidence_header", evidence.headers["x-m7-16-evidence"], "genuine-readonly-snapshot");
    eq("S09.evidence_run_id", evidence.body?.run_id, RUN_ID);
    eq("S09.evidence_status_field", evidence.body?.status, "succeeded");
    eq("S09.evidence_execution_mode", evidence.body?.execution_mode, "real");
    eq("S09.evidence_samples", evidence.body?.asv?.sample_count, SNAPSHOT.asv.sample_count);
    eq("S09.evidence_features", evidence.body?.asv?.feature_count, SNAPSHOT.asv.feature_count);
    eq("S09.evidence_reads", evidence.body?.asv?.total_assignable_reads, SNAPSHOT.asv.total_assignable_reads);
    ok("S09.evidence_pc1_fraction", Math.abs((evidence.body?.pcoa?.variance_explained?.PC1 ?? 0) - 0.506) < 0.001,
      String(evidence.body?.pcoa?.variance_explained?.PC1));
    eq("S09.public_demo_mode", evidence.body?.input?.mode, "public");
    ok("S09.public_demo_labelled_in_ui", /public dataset/i.test(runline), runline);
    ok("S09.no_external_requests", recStudio.external.length === 0, JSON.stringify(recStudio.external));
    ok("S09.no_page_errors", recStudio.pageErrors.length === 0, JSON.stringify(recStudio.pageErrors));

    await capture("04-studio-results", pageA, [
      { name: "run_id", expected: RUN_ID, actual: RUN_ID, pass: runline.includes(RUN_ID) },
      { name: "status", expected: "succeeded", actual: "succeeded", pass: /status succeeded/.test(runline) },
      { name: "execution_mode", expected: "real", actual: "real", pass: /execution real/.test(runline) },
      { name: "samples", expected: 34, actual: samples, pass: samples.includes("Showing 34 of 34") },
      { name: "ASVs", expected: 702, actual: taxonomy, pass: taxonomy.includes("702 assignment") },
      { name: "PC1_variance_fraction", expected: 0.506088, actual: evidence.body?.pcoa?.variance_explained?.PC1,
        pass: Math.abs((evidence.body?.pcoa?.variance_explained?.PC1 ?? 0) - 0.506088) < 1e-6 }
    ], { note: "Genuine M7.14.3 stored result served by the labelled QA evidence shim" });
    await capture("11-studio-mobile", pageA, [
      { name: "mobile_genuine_samples", expected: "Showing 34 of 34", actual: samples, pass: samples.includes("Showing 34 of 34") }
    ], { viewport: { width: 390, height: 844 }, note: "Mobile viewport of the genuine Studio result" });
  });

  // ------------------------------------- 10 / real export bytes + hash
  await scenario("S10", "real feature-table.tsv export: bytes + SHA-256", async () => {
    await pageA.setViewportSize({ width: 1440, height: 900 });
    const [download] = await Promise.all([
      pageA.waitForEvent("download", { timeout: 20000 }),
      pageA.locator("#ex-list .export-item", { hasText: "feature-table.tsv" }).locator("button").click()
    ]);
    const path = join(tmpdir(), `m722b-feature-table-${STAMP}.tsv`);
    await download.saveAs(path);
    const bytes = readFileSync(path);
    const sha = createHash("sha256").update(bytes).digest("hex");
    eq("S10.byte_count", bytes.length, 72865);
    eq("S10.sha256", sha, EXPECTED_SHA);
    const verdict = await pageA.locator("#ex-status").innerText();
    ok("S10.ui_verdict_matches", verdict.includes("MATCHES"), verdict.slice(0, 200));
    await capture("05-studio-exports", pageA, [
      { name: "export_name", expected: "feature-table.tsv", actual: download.suggestedFilename(),
        pass: download.suggestedFilename() === "feature-table.tsv" },
      { name: "byte_count", expected: 72865, actual: bytes.length, pass: bytes.length === 72865 },
      { name: "sha256", expected: EXPECTED_SHA, actual: sha, pass: sha === EXPECTED_SHA },
      { name: "ui_verdict", expected: /MATCHES/, actual: verdict.slice(0, 120), pass: verdict.includes("MATCHES") }
    ], { note: "Actual browser download verified against the stored checksum" });
  });

  // ------------------------------- 11 / interpretation from genuine result
  await scenario("S11", "interpretation grounded in genuine stored fields", async () => {
    const response = await api(pageA, "POST", "/api/assistant/interpret", {
      run_id: RUN_ID, question: "What do the stored diversity and ordination values show?"
    });
    eq("S11.status", response.status, 200);
    interpretResponse = response.body;
    eq("S11.run_id", interpretResponse?.run_id, RUN_ID);
    eq("S11.status_field", interpretResponse?.status, "succeeded");
    const evidence = interpretResponse?.evidence ?? [];
    for (const [field, value] of [
      ["asv.sample_count", 34], ["asv.feature_count", 702], ["asv.total_assignable_reads", 134820]
    ]) {
      ok(`S11.evidence_${field}`, evidence.some((item) => item.field === field && item.value === value),
        JSON.stringify(evidence.filter((item) => item.field === field)));
    }
    eq("S11.no_statistical_findings", (interpretResponse?.statistical_findings ?? []).length, 0);
    ok("S11.no_invented_significance", !/p\s*<\s*0|statistically significant/i.test(JSON.stringify(interpretResponse)),
      "no p-value or significance claim from the deterministic reader");
    ok("S11.honest_answer_scope", /no significance test was reported/.test(interpretResponse?.answer_scope ?? ""),
      interpretResponse?.answer_scope?.slice(0, 200));
    await reportPage(contextA, "07-interpretation", "M7.22B interpretation of the genuine result",
      {
        run_id: interpretResponse?.run_id,
        status: interpretResponse?.status,
        evidence: evidence,
        statistical_findings: interpretResponse?.statistical_findings,
        interpretations: interpretResponse?.interpretations,
        answer_scope: interpretResponse?.answer_scope
      }, [
        { name: "evidence_count", expected: "> 0", actual: evidence.length, pass: evidence.length > 0 },
        { name: "statistical_findings", expected: 0, actual: (interpretResponse?.statistical_findings ?? []).length,
          pass: (interpretResponse?.statistical_findings ?? []).length === 0 }
      ]);
  });

  // ------------------------------------- 12 / recovery + run history
  await scenario("S12", "recovery evidence + owner gate + workspace run history", async () => {
    const recovery = await api(pageA, "GET", `/api/ai/runs/${RUN_ID}/recovery`);
    eq("S12.shim_recovery_status", recovery.status, 200);
    eq("S12.shim_evidence_header", recovery.headers["x-m7-16-evidence"], "genuine-readonly-snapshot");
    recoveryResponse = recovery.body;
    eq("S12.recovery_run_id", recoveryResponse?.run_id, RUN_ID);
    eq("S12.recovery_execution_mode", recoveryResponse?.execution_mode, "real");
    eq("S12.recovery_plan_type", recoveryResponse?.plan?.workflow_type, "microbiome");
    ok("S12.recovery_jobs", (recoveryResponse?.jobs ?? []).length > 0);
    ok("S12.recovery_artifacts", (recoveryResponse?.artifacts ?? []).length > 0);
    // The shim returns the RAW stored snapshot; the product handler adds
    // evidence_only. That field is verified below with the real handler.
    ok("S12.shim_omits_evidence_only", !Object.hasOwn(recoveryResponse ?? {}, "evidence_only"),
      "documented shim limitation; product-handler field asserted in-process");

    const history = await api(pageA, "GET", `/api/workspace/projects/${projectId}/runs`);
    eq("S12.history_status", history.status, 200);
    ok("S12.history_has_run", (history.body?.runs ?? []).some((item) => item.id === runId),
      JSON.stringify((history.body?.runs ?? []).map((item) => item.id)));

    // In-process contract check of the REAL recovery handler against fake D1
    // (no live job, no provider call): evidence_only + owner gate. Two separate
    // fake DBs give two distinct Better Auth owners (the fixture caches by db).
    const PRIVATE_RUN = "job_1111111111111111";
    const fixture = () => createFakeD1AI({
      projects: [], datasets: [], workspace_runs: [],
      jobs: [
        {
          public_id: RUN_ID, plan_id: "plan_c3a2d99e94d498c4", step_id: "step_1",
          status: "succeeded", tool_id: "microbiome-worker", params_json: "{}",
          inputs_json: "{}", consent_json: "{}", backend: "local", execution_mode: "real",
          created_at: "2026-11-30T00:00:00.000Z", result_json: null
        },
        {
          public_id: PRIVATE_RUN, plan_id: "plan_1111111111111111", step_id: "step_1",
          status: "draft", tool_id: "microbiome-worker", params_json: "{}",
          inputs_json: "{}", consent_json: "{}", backend: "local", execution_mode: "real",
          created_at: "2026-11-30T00:00:00.000Z", result_json: null
        }
      ],
      microbiome_run_ownership: [
        { run_id: RUN_ID, owner: null, project_id: null, is_demo: 1 },
        { run_id: PRIVATE_RUN, owner: null, project_id: null, is_demo: 0 }
      ]
    });
    const fixtureA = fixture();
    const fixtureB = fixture();
    ok("S12.fake_d1_tables", Boolean(fixtureA.state.tables.jobs && fixtureA.state.tables.microbiome_run_ownership));
    const envA = mockAIEnv(fixtureA.db, TOKEN_A);
    const envB = mockAIEnv(fixtureB.db, TOKEN_A);
    const fetchWorker = createFetch(handlers);
    const sessionA = await humanSession(envA, { origin: "https://m722b.test", label: "m722b-recovery-A" });
    const sessionB = await humanSession(envB, { origin: "https://m722b.test", label: "m722b-recovery-B" });
    ok("S12.two_distinct_owners", sessionA.owner !== sessionB.owner,
      `${sessionA.owner} vs ${sessionB.owner}`);
    for (const state of [fixtureA.state, fixtureB.state]) {
      const row = state.tables.microbiome_run_ownership.find((item) => item.run_id === PRIVATE_RUN);
      row.owner = sessionA.owner;
    }
    const recoveryRequest = (id, session) => new Request(`https://m722b.test/api/ai/runs/${id}/recovery`,
      { headers: humanHeaders(session) });
    const realRecovery = await fetchWorker(recoveryRequest(RUN_ID, sessionA), envA, {});
    const realBody = await realRecovery.json();
    eq("S12.handler_status", realRecovery.status, 200);
    eq("S12.handler_evidence_only", realBody.evidence_only, true);
    eq("S12.handler_recovery_basis", realBody.recovery_basis, "original_stored_ai_run_record");
    const ownerRead = await fetchWorker(recoveryRequest(PRIVATE_RUN, sessionA), envA, {});
    eq("S12.owner_can_recover", ownerRead.status, 200);
    const foreignRead = await fetchWorker(recoveryRequest(PRIVATE_RUN, sessionB), envB, {});
    eq("S12.foreign_owner_denied", foreignRead.status, 403);
    eq("S12.foreign_denial_code", (await foreignRead.json()).code, "no_access");

    await reportPage(contextA, "06-recovery", "M7.22B recovery evidence (genuine stored snapshot)",
      {
        shim_status: recovery.status,
        shim_evidence_header: recovery.headers["x-m7-16-evidence"],
        run_id: recoveryResponse?.run_id,
        execution_mode: recoveryResponse?.execution_mode,
        plan: recoveryResponse?.plan ? { goal: recoveryResponse.plan.goal, workflow_type: recoveryResponse.plan.workflow_type } : null,
        jobs: recoveryResponse?.jobs?.length,
        artifacts: recoveryResponse?.artifacts?.length,
        product_handler_evidence_only: realBody.evidence_only,
        product_handler_recovery_basis: realBody.recovery_basis,
        foreign_owner_status: foreignRead.status,
        shim_note: "The QA shim serves the raw genuine snapshot; evidence_only is added by the product handler (verified in-process)."
      }, [
        { name: "recovery_run_id", expected: RUN_ID, actual: recoveryResponse?.run_id, pass: recoveryResponse?.run_id === RUN_ID },
        { name: "execution_mode", expected: "real", actual: recoveryResponse?.execution_mode, pass: recoveryResponse?.execution_mode === "real" },
        { name: "product_handler_evidence_only", expected: true, actual: realBody.evidence_only, pass: realBody.evidence_only === true },
        { name: "foreign_owner_status", expected: 403, actual: foreignRead.status, pass: foreignRead.status === 403 }
      ]);
  });

  // ---------------------------- 13 / full workflow DTO across all 12 checks
  await scenario("S13", "workflow DTO: 8 ordered steps, owner-scoped, honest", async () => {
    const response = await api(pageA, "GET",
      `/api/workflow?project=${projectId}&dataset=${datasetId}&run=${runId}`);
    eq("S13.status", response.status, 200);
    if (response.status !== 200) {
      record("S13.aborted_no_dto", false, response.text.slice(0, 200));
      return;
    }
    const dto = response.body;
    eq("S13.version", dto?.workflow_version, "1.0.0-m7.22b");
    eq("S13.access", dto?.access, "human_session");
    eq("S13.step_count", dto?.steps?.length, 8);
    eq("S13.step_order", dto?.steps?.map((step) => step.id), STEP_IDS);
    eq("S13.project_state", dto?.steps?.[0]?.state, "complete");
    eq("S13.dataset_state", dto?.steps?.[1]?.state, "ready");
    eq("S13.question_state", dto?.steps?.[2]?.state, "ready");
    eq("S13.plan_state", dto?.steps?.[3]?.state, "ready");
    eq("S13.approval_state", dto?.steps?.[4]?.state, "requires_approval");
    eq("S13.execution_state", dto?.steps?.[5]?.state, "unavailable");
    eq("S13.results_state", dto?.steps?.[6]?.state, "verify_with_studio");
    eq("S13.recovery_state", dto?.steps?.[7]?.state, "ready");
    eq("S13.ai_generated", dto?.ai?.generated, false);
    eq("S13.execution_available", dto?.execution?.available, false);
    eq("S13.results_state_field", dto?.results?.state, "verify_with_studio");
    eq("S13.requires_explicit_action", dto?.approval?.requires_explicit_action, true);
    ok("S13.studio_url_hint", dto?.results?.studio_url?.includes(RUN_ID) || dto?.results?.studio_url?.includes(runId),
      dto?.results?.studio_url);
    ok("S13.no_secrets", !/usr_|owner_|@example\.test|r2:\/\/|fasta_text|ACGT/.test(response.text),
      "no owner id, email, storage reference or sequence bytes");
    ok("S13.no_hash_leak", !response.text.includes(datasetDigest));
    eq("S13.no_generated_section", Object.hasOwn(dto, "generated"), false);

    const assertions = [
      { name: "workflow_version", expected: "1.0.0-m7.22b", actual: dto.workflow_version, pass: dto.workflow_version === "1.0.0-m7.22b" },
      { name: "steps", expected: STEP_IDS.join(","), actual: dto.steps.map((s) => s.id).join(","),
        pass: JSON.stringify(dto.steps.map((s) => s.id)) === JSON.stringify(STEP_IDS) },
      { name: "ai.generated", expected: false, actual: dto.ai.generated, pass: dto.ai.generated === false },
      { name: "execution.available", expected: false, actual: dto.execution.available, pass: dto.execution.available === false },
      { name: "results.state", expected: "verify_with_studio", actual: dto.results.state, pass: dto.results.state === "verify_with_studio" },
      { name: "sha256_absent", expected: false, actual: response.text.includes(datasetDigest), pass: !response.text.includes(datasetDigest) }
    ];
    await reportPage(contextA, "01-workflow-dto", "M7.22B workflow DTO — full journey (desktop)",
      { workflow_dto: dto }, assertions);
    await reportPage(contextA, "10-workflow-dto-mobile", "M7.22B workflow DTO — full journey (mobile)",
      { workflow_dto: { steps: dto.steps, ai: dto.ai, execution: dto.execution, approval: dto.approval, results: dto.results, project: dto.project } },
      assertions, { viewport: { width: 390, height: 844 } });
  });

  // ----------------------------------------- 14 / second owner cannot read
  await scenario("S14", "cross-owner boundary: neutral 404 for B", async () => {
    const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const pageB = await contextB.newPage();
    const obsB = observe(pageB);
    await pageB.goto(`${BASE}/workspace.html`);
    await pageB.fill("#ws-auth-email", EMAIL_B);
    await pageB.fill("#ws-auth-name", "M7.22B Researcher B");
    await pageB.fill("#ws-auth-password", PASSWORD);
    await pageB.click("#ws-auth-signup");
    await pageB.waitForFunction((email) => document.getElementById("ws-session-identity").textContent.includes(email), EMAIL_B);
    const ownerProject = await api(pageB, "GET", `/api/workspace/projects/${projectId}`);
    ok("S14.project_denied", [403, 404].includes(ownerProject.status), String(ownerProject.status));
    eq("S14.project_no_body", ownerProject.body?.project, undefined);
    const ownerWorkflow = await api(pageB, "GET", `/api/workflow?project=${projectId}`);
    eq("S14.workflow_denied", ownerWorkflow.status, 404);
    ok("S14.no_project_id_leak", !ownerWorkflow.text.includes(projectId), "404 body contains no foreign id");
    eq("S14.denial_message", /Project not found/i.test(ownerWorkflow.text), true);
    ok("S14.only_expected_4xx", obsB.http4xx.every((line) => line.includes(projectId)),
      JSON.stringify(obsB.http4xx.slice(0, 4)));
    ok("S14.no_external_requests_B", obsB.external.length === 0, JSON.stringify(obsB.external));
    await reportPage(contextB, "08-cross-owner", "M7.22B cross-owner boundary (second human session)",
      {
        researcher: EMAIL_B,
        project_status: ownerProject.status,
        project_body: ownerProject.body,
        workflow_status: ownerWorkflow.status,
        workflow_body: ownerWorkflow.body
      }, [
        { name: "workflow_status", expected: 404, actual: ownerWorkflow.status, pass: ownerWorkflow.status === 404 },
        { name: "project_id_absent", expected: false, actual: ownerWorkflow.text.includes(projectId),
          pass: !ownerWorkflow.text.includes(projectId) }
      ]);
    await contextB.close();
  });

  // -------------------------------------------- 15 / real sign-out + denial
  await scenario("S15", "sign-out clears cookie; protected endpoints fail", async () => {
    await pageA.goto(`${BASE}/workspace.html`);
    await pageA.waitForFunction((email) => document.getElementById("ws-session-identity").textContent.includes(email), EMAIL_A);
    await pageA.click("#ws-auth-signout");
    await pageA.waitForFunction(() => document.getElementById("ws-session-identity").textContent.includes("Not signed in"));
    const session = await api(pageA, "GET", "/api/auth/get-session");
    eq("S15.session_after_signout", session.body, null);
    const workflow = await api(pageA, "GET", "/api/workflow");
    eq("S15.workflow_after_signout", workflow.status, 401);
    const question = await api(pageA, "POST", "/api/assistant/questions", {
      question: "Which taxa are associated with body site?", project: projectId
    });
    eq("S15.question_after_signout", question.status, 401);
    ok("S15.no_session_identity", !(await pageA.locator("#ws-mode-label").innerText()).includes("verified researcher session"));
    await capture("09-signed-out", pageA, [
      { name: "session_after_signout", expected: null, actual: session.body, pass: session.body === null },
      { name: "workflow_after_signout", expected: 401, actual: workflow.status, pass: workflow.status === 401 },
      { name: "question_after_signout", expected: 401, actual: question.status, pass: question.status === 401 }
    ], { note: "Real server sign-out; protected API calls fail afterwards" });
  });

  ok("GLOBAL.no_external_requests_A", obsA.external.length === 0, JSON.stringify(obsA.external));
  ok("GLOBAL.no_page_errors_A", obsA.pageErrors.length === 0, JSON.stringify(obsA.pageErrors));
  ok("GLOBAL.no_failed_requests_A", obsA.failed.length === 0, JSON.stringify(obsA.failed));
} finally {
  await browser.close();
  runtime.cleanup();
}

const failed = findings.filter((finding) => !finding.pass);
const summary = {
  generated_at: new Date().toISOString(),
  runtime_started: runtime.started,
  totals: { assertions: findings.length, pass: findings.length - failed.length, fail: failed.length },
  scenarios,
  findings
};
writeFileSync(join(OUT, "results.json"), JSON.stringify(summary, null, 2));
console.log(`\nM7.22B E2E: ${scenarios.filter((s) => s.failed === 0).length}/${scenarios.length} scenarios passed; ` +
  `${findings.length - failed.length}/${findings.length} assertions passed; ${failed.length} failed.`);
console.log(`Evidence: ${OUT}`);
if (failed.length) {
  for (const finding of failed) console.log(`  FAILED ${finding.name} :: ${finding.detail}`);
  process.exitCode = 1;
}
