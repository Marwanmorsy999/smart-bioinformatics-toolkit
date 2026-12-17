// M7.22C ACCEPTANCE — ONE continuous real-browser researcher journey.
//
// Tests the changed Workbench where GET /api/workflow is the PRIMARY journey
// source. Everything runs against the isolated local Worker started by the
// M7.22B helper (fresh disposable D1, AUTH_ENABLED=true, Better Auth cookie
// sessions, QA evidence shim). No provider is enabled, no job is submitted,
// no consent is granted, no hosted resource is contacted.
//
// Usage (from web-platform/):
//   M722B_STATE_DIR=D:/DevCache/Temp/m722c-e2e-state-<stamp> \
//   M722B_WORKER_PORT=8807 M722B_SHIM_PORT=8757 \
//   node tests/m7_22c_workbench_journey.e2e.mjs
// Output: evidence-m7-22c/*.png + *.assertions.json + results.json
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
const OUT = resolve(process.env.M722C_EVIDENCE_DIR ?? join(REPO_ROOT, "evidence-m7-22c"));
const SNAPSHOT = JSON.parse(readFileSync(join(REPO_ROOT, "docs", "preview", "m715-result-snapshot.json"), "utf8"));
const RUN_ID = "job_a8817e35d7534d98";
const PRIVATE_RUN = "job_1111111111111111";
const EXPECTED_SHA = "ba92b7020d63f5679c43c79832f9c6a2c244faed2b4ef824fdec746b06c0f697";
const EXPECTED_BYTES = 72865;
const PASSWORD = "ResearchPassw0rd!m716";
const STAMP = `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
const EMAIL_A = `m722c-a-${STAMP}@example.test`;
const EMAIL_B = `m722c-b-${STAMP}@example.test`;
const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "tablet", width: 980, height: 900 },
  { name: "mobile", width: 390, height: 844 }
];
const WORKFLOW_STEPS = ["project", "dataset", "question", "plan", "review_approval", "execution", "results", "recovery"];
mkdirSync(OUT, { recursive: true });

// ------------------------------------------------------------------- logging
const findings = [];
const scenarios = [];
const screenshots = [];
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
    record(`${id}.fatal`, false, `${error?.message ?? error}\n${error?.stack ?? ""}`.slice(0, 1800));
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

/** The Workbench keeps its #wb-auth-* controls in a collapsed <details>. */
async function openAccess(page) {
  await page.locator("#wb-access").evaluate((el) => { el.open = true; });
}

function observe(page) {
  const captured = { consoleErrors: [], pageErrors: [], failed: [], external: [], http4xx: [], mutating: [], jobSubmissions: [] };
  page.on("console", (message) => { if (message.type() === "error") captured.consoleErrors.push(message.text().slice(0, 300)); });
  page.on("pageerror", (error) => captured.pageErrors.push(error.message.slice(0, 300)));
  page.on("requestfailed", (request) => {
    if (request.failure()?.errorText === "net::ERR_ABORTED") return;
    captured.failed.push(`${request.url()} ${request.failure()?.errorText ?? ""}`);
  });
  page.on("request", (request) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())
      && /\/api\/(ai\/workflows|assistant\/plans|providers\/consent|workspace\/runs)/.test(request.url())) {
      captured.mutating.push(`${request.method()} ${new URL(request.url()).pathname}`);
    }
    // Only these endpoints can actually start a scientific job. Plan proposals
    // are unsubmitted by contract and are NOT job submissions.
    if (request.method() === "POST" && /\/api\/ai\/workflows\/[^/]+\/run$/.test(new URL(request.url()).pathname)) {
      captured.jobSubmissions.push(new URL(request.url()).pathname);
    }
    let host;
    try { host = new URL(request.url()).hostname; } catch { return; }
    if (!["127.0.0.1", "localhost"].includes(host)) captured.external.push(`${host} ${request.url()}`);
  });
  page.on("response", (response) => {
    if (response.status() >= 400) captured.http4xx.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  return captured;
}

/** Capture every /api/workflow read with proof of same-origin credentials.
 *  Playwright's request.headers() omits Cookies; allHeaders() includes them. */
function observeWorkflow(page) {
  const raw = [];
  const responses = [];
  page.on("request", (request) => {
    const url = request.url();
    if (!url.includes("/api/workflow")) return;
    let parsed;
    try { parsed = new URL(url); } catch { return; }
    let pageOrigin = null;
    try { pageOrigin = new URL(page.url()).origin; } catch { /* navigating */ }
    raw.push({
      at: new Date().toISOString(), method: request.method(), path: parsed.pathname,
      query: parsed.search, origin: parsed.origin, pageOrigin,
      headersPromise: request.allHeaders().catch(() => ({}))
    });
  });
  page.on("response", (response) => {
    if (!response.url().includes("/api/workflow")) return;
    responses.push({ at: new Date().toISOString(), status: response.status(), path: new URL(response.url()).pathname,
      query: new URL(response.url()).search });
  });
  return {
    raw, responses,
    async views() {
      return Promise.all(raw.map(async (item) => {
        const headers = await item.headersPromise;
        const cookieNames = String(headers.cookie ?? headers.Cookie ?? "").split(";")
          .map((pair) => pair.trim().split("=")[0]).filter(Boolean);
        return {
          at: item.at, method: item.method, path: item.path, query: item.query,
          origin: item.origin, sameOrigin: item.origin === item.pageOrigin,
          cookieNames, hasCredentials: cookieNames.length > 0,
          hasAgentToken: Boolean(headers["x-agent-token"] || headers["X-Agent-Token"]),
          relevantHeaderKeys: Object.keys(headers).filter((key) => /cookie|token|authorization|credential/i.test(key))
        };
      }));
    }
  };
}

const escapeHtml = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function capture(label, page, assertions, { viewport, note = "", element = null } = {}) {
  const vp = viewport ?? { width: page.viewportSize()?.width ?? 1440, height: page.viewportSize()?.height ?? 900 };
  await page.setViewportSize(vp);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const full = [...assertions, {
    name: "no_horizontal_overflow", expected: "<= 1px",
    actual: `${overflow}px at ${vp.width}x${vp.height}`, pass: overflow <= 1
  }];
  const file = join(OUT, `${label}.png`);
  if (element) await page.locator(element).screenshot({ path: file });
  else await page.screenshot({ path: file, fullPage: true });
  writeFileSync(join(OUT, `${label}.assertions.json`), JSON.stringify({
    label, viewport: vp, element, note, captured_at: new Date().toISOString(), assertions: full
  }, null, 2));
  screenshots.push({ label, file, viewport: vp, element, note });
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
  <p class="note">Local acceptance evidence — values copied verbatim from real API responses captured during the M7.22C single-session browser journey.</p>
  <div class="grid">${Object.entries(data).map(([key, value]) => `<section class="card ${/json|dto|plan|body|brief|snapshot/i.test(key) ? "full" : ""}">
  <h2>${escapeHtml(key)}</h2><pre>${escapeHtml(typeof value === "string" ? value : JSON.stringify(value, null, 2))}</pre></section>`).join("")}</div></body></html>`;
  await page.setContent(html, { waitUntil: "load" });
  await capture(label, page, assertions, { viewport, note: title });
  await page.close();
}

// ------------------------------------------------------------------- runtime
const runtime = await ensureRuntime();
const BASE = runtime.base;
console.log(`M7.22C runtime: base=${BASE} worker=${runtime.worker} started=${JSON.stringify(runtime.started)}`);

const browser = await chromium.launch({ headless: true });
const contextA = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, deviceScaleFactor: 1 });
const pageA = await contextA.newPage();
const obsA = observe(pageA);
const wfA = observeWorkflow(pageA);

let projectId = null;
let projectName = null;
let datasetId = null;
let datasetName = null;
let datasetDigest = null;
let runId = null;
let runsBefore = null;
let runsAfterDraft = null;
let workflowDto = null;
let associationBrief = null;
let reasonBody = null;
let associationPlan = null;
let identificationPlan = null;
let studioEvidence = null;
let downloadInfo = null;
let recoveredValues = null;
let sessionProof = null;
let screenshotPlan = null;

const projectUrl = (view = "overview") => `${BASE}/workbench.html?project=${encodeURIComponent(projectId)}&view=${view}`;
const studioUrl = () => `${BASE}/microbiome-studio.html?run_id=${RUN_ID}&project=${encodeURIComponent(projectId)}`;

try {
  // ================================================== 1 / real sign-up in Workbench
  await scenario("S01", "Workbench #wb-auth-* sign-up => genuine server-verified session", async () => {
    await pageA.goto(`${BASE}/workbench.html`);
    await openAccess(pageA);
    await pageA.waitForSelector("#wb-session-identity");
    ok("S01.anonymous_banner", (await pageA.locator("#wb-session-identity").innerText()).includes("Not signed in"));
    await pageA.fill("#wb-auth-email", EMAIL_A);
    await pageA.fill("#wb-auth-name", "M7.22C Workbench Researcher");
    await pageA.fill("#wb-auth-password", PASSWORD);
    await pageA.click("#wb-auth-signup");
    await pageA.waitForFunction((email) => document.getElementById("wb-session-identity").textContent.includes(email), EMAIL_A);
    const label = await pageA.locator("#wb-mode-label").innerText();
    ok("S01.mode_label", label.includes("server-verified researcher session"), label);
    const session = await api(pageA, "GET", "/api/auth/get-session");
    eq("S01.get_session_status", session.status, 200);
    ok("S01.session_email", JSON.stringify(session.body).includes(EMAIL_A), "server session payload contains the signed-in email");
    sessionProof = { email: EMAIL_A, session_status: session.status, mode_label: label,
      session_user_id: session.body?.user?.id ?? session.body?.session?.userId ?? null };
    // Research Home must be built from a real server roster (/api/workflow).
    await pageA.waitForFunction(() => document.querySelectorAll("#wb-project-list button").length > 0
      || /No projects yet/.test(document.getElementById("wb-project-list").textContent));
    const roster = await api(pageA, "GET", "/api/workflow");
    eq("S01.roster_status", roster.status, 200);
    ok("S01.roster_is_array", Array.isArray(roster.body?.projects), `projects=${Array.isArray(roster.body?.projects) ? roster.body.projects.length : "not an array"}`);
    const homeCards = await pageA.locator("#wb-project-list button").count();
    ok("S01.home_from_real_data", homeCards === (roster.body?.projects?.length ?? 0),
      `cards=${homeCards} roster=${roster.body?.projects?.length}`);
    ok("S01.home_empty_state_honest", homeCards > 0 || /No projects yet/.test(await pageA.locator("#wb-project-list").innerText()),
      "fresh account shows the honest empty roster, never invented projects");
  });

  await scenario("SHOT-home", "Research Home screenshots (3 viewports)", async () => {
    for (const vp of VIEWPORTS) {
      await pageA.setViewportSize({ width: vp.width, height: vp.height });
      await pageA.goto(`${BASE}/workbench.html`);
      await openAccess(pageA);
      await pageA.waitForFunction((email) => document.getElementById("wb-session-identity").textContent.includes(email), EMAIL_A);
      await pageA.waitForFunction(() => document.querySelectorAll("#wb-project-list button").length > 0
        || /No projects yet/.test(document.getElementById("wb-project-list").textContent));
      const cards = await pageA.locator("#wb-project-list button").count();
      const rosterNow = await api(pageA, "GET", "/api/workflow");
      const expectedCards = rosterNow.body?.projects?.length ?? 0;
      await capture(`01-home-${vp.name}`, pageA, [
        { name: "cards_match_real_roster", expected: expectedCards, actual: cards, pass: cards === expectedCards },
        { name: "home_visible", expected: true, actual: !(await pageA.locator("#wb-home").isHidden()), pass: !(await pageA.locator("#wb-home").isHidden()) }
      ], { viewport: { width: vp.width, height: vp.height }, note: `Research Home at ${vp.name}` });
    }
    await pageA.setViewportSize({ width: 1440, height: 900 });
  });

  // ================================================== 2 / create + open project
  await scenario("S02", "create and open an owner-scoped project through Workbench UI", async () => {
    projectName = `M7.22C journal ${STAMP}`;
    await pageA.goto(`${BASE}/workbench.html`);
    await openAccess(pageA);
    await pageA.waitForFunction((email) => document.getElementById("wb-session-identity").textContent.includes(email), EMAIL_A);
    await pageA.click("#wb-new-project");
    await pageA.fill("#wb-project-name", projectName);
    await pageA.fill("#wb-project-objective", "Assess body-site association on genuine stored evidence");
    await pageA.fill("#wb-project-description", "M7.22C continuous browser journey");
    const createResponsePromise = pageA.waitForResponse((response) => {
      const request = response.request();
      let pathname = "";
      try { pathname = new URL(response.url()).pathname; } catch { /* ignore non-URL */ }
      return request.method() === "POST" && pathname === "/api/workspace/projects";
    }, { timeout: 30000 });
    await pageA.click("#wb-project-create");
    const createResponse = await createResponsePromise;
    const createText = await createResponse.text();
    let createBody = null;
    try { createBody = JSON.parse(createText); } catch { /* report the bounded raw response below */ }
    const createProjectId = createBody?.project?.id ?? createBody?.project?.public_id ?? null;
    ok("S02.create_http_201", createResponse.status() === 201,
      `HTTP ${createResponse.status()} body=${createText.slice(0, 500)}`);
    ok("S02.create_response_project_id", /^proj_[0-9a-f]{16}$/.test(String(createProjectId ?? "")),
      `project_id=${createProjectId ?? "missing"} response_keys=${Object.keys(createBody ?? {}).join(",")}`);
    if (createResponse.status() !== 201 || !/^proj_[0-9a-f]{16}$/.test(String(createProjectId ?? ""))) {
      throw new Error(`Workspace project create did not return a valid project_ id: HTTP ${createResponse.status()} ${createText.slice(0, 500)}`);
    }
    await pageA.waitForSelector("#wb-project:not([hidden])", { timeout: 30000 });
    await pageA.waitForFunction(() => /Journey loaded from the read-only server workflow summary/.test(
      document.getElementById("wb-journey-status").textContent), null, { timeout: 30000 });
    const urlProjectId = new URL(pageA.url()).searchParams.get("project");
    projectId = createProjectId;
    eq("S02.url_project_matches_create_response", urlProjectId, projectId);
    ok("S02.project_public_id", /^proj_[0-9a-f]{16}$/.test(projectId ?? ""), projectId);
    eq("S02.project_name_rendered", await pageA.locator("#wb-view-name").innerText(), projectName);
    ok("S02.project_url", /[?&]project=proj_[0-9a-f]{16}/.test(pageA.url()), pageA.url());
    const runs = await api(pageA, "GET", `/api/workspace/projects/${projectId}/runs`);
    eq("S02.runs_status", runs.status, 200);
    runsBefore = runs.body?.runs?.length ?? -1;
    const owned = await api(pageA, "GET", `/api/workspace/projects/${projectId}`);
    eq("S02.owner_project_status", owned.status, 200);
    eq("S02.owner_project_id", owned.body?.project?.id, projectId);
  });

  await scenario("SHOT-workspace", "Project workspace + journey panel screenshots (3 viewports)", async () => {
    for (const vp of VIEWPORTS) {
      await pageA.setViewportSize({ width: vp.width, height: vp.height });
      await pageA.goto(projectUrl("overview"));
      await pageA.waitForFunction((id) => document.getElementById("wb-view-meta").textContent.includes(id)
        && /Journey loaded from the read-only server workflow summary/.test(document.getElementById("wb-journey-status").textContent),
        projectId, { timeout: 30000 });
      await capture(`02-workspace-${vp.name}`, pageA, [
        { name: "project_id", expected: projectId, actual: projectId, pass: Boolean(projectId) },
        { name: "journey_loaded", expected: true, actual: true, pass: /Journey loaded/.test(await pageA.locator("#wb-journey-status").innerText()) }
      ], { viewport: { width: vp.width, height: vp.height }, note: `Project workspace at ${vp.name}` });
      await capture(`03-journey-${vp.name}`, pageA, [
        { name: "journey_version", expected: "1.0.0-m7.22b", actual: (await pageA.locator("#wb-journey-status").innerText()).match(/version ([\w.-]+)/)?.[1],
          pass: (await pageA.locator("#wb-journey-status").innerText()).includes("1.0.0-m7.22b") },
        { name: "step_count", expected: WORKFLOW_STEPS.length, actual: await pageA.locator("#wb-journey-steps li").count(),
          pass: (await pageA.locator("#wb-journey-steps li").count()) === WORKFLOW_STEPS.length }
      ], { viewport: { width: vp.width, height: vp.height }, element: "#wb-journey", note: `Research journey panel at ${vp.name}` });
    }
    await pageA.setViewportSize({ width: 1440, height: 900 });
  });

  // ================================================== 3 / real dataset metadata
  await scenario("S03", "register dataset via real API; validation state never upgraded", async () => {
    await pageA.goto(projectUrl("datasets"));
    await pageA.waitForFunction((id) => document.getElementById("wb-view-meta").textContent.includes(id), projectId);
    datasetName = `m722c-panel-${STAMP}.fastq.gz`;
    datasetDigest = createHash("sha256").update(`m722c-dataset-${STAMP}`).digest("hex");
    await pageA.fill("#wb-ds-filename", datasetName);
    await pageA.fill("#wb-ds-size", "4321");
    await pageA.fill("#wb-ds-sha256", datasetDigest);
    await pageA.fill("#wb-ds-format", "fastq");
    await pageA.fill("#wb-ds-source", "metadata-import");
    await pageA.selectOption("#wb-ds-validation", "warn");
    await pageA.click("#wb-ds-register");
    await pageA.waitForFunction((name) => document.getElementById("wb-datasets-body").textContent.includes(name), datasetName);
    const row = await pageA.locator("#wb-datasets-body tr", { hasText: datasetName }).innerText();
    ok("S03.ui_validation_warn", /\bwarn\b/.test(row), row);
    ok("S03.ui_not_upgraded", !/\bpassed\b/.test(row), row);
    const response = await api(pageA, "GET", `/api/workflow?project=${projectId}`);
    eq("S03.status", response.status, 200);
    workflowDto = response.body;
    const dataset = (response.body?.datasets ?? []).find((item) => item.filename === datasetName);
    eq("S03.validation_state_is_stored_warn", dataset?.validation_state, "warn");
    eq("S03.availability", dataset?.availability, "metadata_only");
    eq("S03.storage_policy", dataset?.storage_policy, "metadata-only");
    eq("S03.size_bytes", dataset?.size_bytes, 4321);
    datasetId = dataset?.id ?? null;
    ok("S03.dataset_public_id", /^ds_[0-9a-f]{16}$/.test(datasetId ?? ""), datasetId);
    // Create ONE draft run record through the real API. This records metadata
    // only; it never submits or executes a job.
    const draft = await api(pageA, "POST", `/api/workspace/projects/${projectId}/runs`, {
      workflow_id: "16s-rrna-identification", objective: "M7.22C draft only — no execution",
      dataset_ids: [datasetId], params: {}, execution_provider: "", execution_mode: "real"
    });
    ok("S03.draft_run_created", [200, 201].includes(draft.status), `${draft.status} ${draft.text.slice(0, 160)}`);
    runId = draft.body?.run?.id ?? null;
    ok("S03.draft_run_id", /^(run|job)_[0-9a-f]{16}$/.test(runId ?? ""), runId);
    const afterDraft = await api(pageA, "GET", `/api/workspace/projects/${projectId}/runs`);
    runsAfterDraft = afterDraft.body?.runs?.length ?? -1;
    eq("S03.draft_is_draft", afterDraft.body?.runs?.find((r) => r.id === runId)?.state, "draft");
    ok("S03.no_sha256_in_dto", !response.text.includes(datasetDigest), "SHA-256 not present in workflow DTO");
    ok("S03.no_storage_ref_in_dto", !/r2:\/\/|storage_ref|fasta_text|ACGT/.test(response.text), "no storage reference or sequence bytes");

    // A workspace run_ record is not a legacy AI job_/Studio result. Verify
    // that the journey links to its owner-gated workspace detail and that the
    // Workbench recovery control reads that record instead of calling /ai/runs.
    const selectedJourney = await api(pageA, "GET", `/api/workflow?project=${projectId}&run=${runId}`);
    eq("S03.selected_run_workflow_status", selectedJourney.status, 200);
    eq("S03.workspace_run_target", selectedJourney.body?.results?.workspace_run_id, runId);
    eq("S03.workspace_run_studio_url", selectedJourney.body?.results?.studio_url, null);
    eq("S03.workspace_run_url", selectedJourney.body?.results?.workspace_run_url, `/api/workspace/runs/${runId}`);
    eq("S03.workspace_run_results_step", selectedJourney.body?.steps?.find((step) => step.id === "results")?.state, "ready");

    await pageA.goto(`${BASE}/workbench.html?project=${encodeURIComponent(projectId)}&run=${encodeURIComponent(runId)}&view=overview`);
    await pageA.waitForFunction(() => {
      const button = [...document.querySelectorAll("#wb-journey-results-links button")]
        .find((entry) => entry.textContent.includes("Inspect project run detail"));
      return Boolean(button);
    }, null, { timeout: 30000 });
    await pageA.click("#wb-journey-results-links button");
    await pageA.waitForSelector("#wb-run-detail:not([hidden])");
    eq("S03.workspace_detail_link", await pageA.locator("#wb-recovery-link").getAttribute("href"),
      `/api/workspace/runs/${runId}`);
    ok("S03.workspace_detail_label",
      (await pageA.locator("#wb-recovery-link").innerText()).includes("Workspace run record"));
    eq("S03.workspace_load_label", await pageA.locator("#wb-recovery-load").innerText(), "Load workspace run detail");
    await pageA.click("#wb-recovery-load");
    await pageA.waitForFunction(() => document.getElementById("wb-recovery-output").textContent.includes('"state": "draft"'));
    ok("S03.workspace_detail_loaded",
      /HTTP 200/.test(await pageA.locator("#wb-recovery-output").innerText()),
      (await pageA.locator("#wb-recovery-output").innerText()).slice(0, 160));

    await reportPage(contextA, "04-dataset-dto", "M7.22C dataset validation state (real workflow DTO)",
      { validation_state: dataset?.validation_state, availability: dataset?.availability,
        storage_policy: dataset?.storage_policy, size_bytes: dataset?.size_bytes,
        sha256_absent_from_dto: !response.text.includes(datasetDigest), ui_row: row }, [
      { name: "validation_state", expected: "warn", actual: dataset?.validation_state, pass: dataset?.validation_state === "warn" },
      { name: "availability", expected: "metadata_only", actual: dataset?.availability, pass: dataset?.availability === "metadata_only" },
      { name: "sha256_absent", expected: true, actual: !response.text.includes(datasetDigest), pass: !response.text.includes(datasetDigest) }
    ]);
  });

  // ================================================== 4 / deterministic brief
  await scenario("S04", "Assistant submits real deterministic question brief", async () => {
    const question = "Which taxa are associated with body site in this project?";
    await pageA.goto(projectUrl("assistant"));
    await pageA.waitForFunction(() => {
      const input = document.getElementById("wb-assistant-input");
      return input && !input.disabled;
    }, null, { timeout: 30000 });
    await pageA.fill("#wb-assistant-input", question);
    await pageA.click("#wb-assistant-ask");
    await pageA.waitForFunction(() => document.getElementById("wb-assistant-timeline").textContent.includes("Question kind:"), null, { timeout: 30000 });
    const timeline = await pageA.locator("#wb-assistant-timeline").innerText();
    ok("S04.ui_question_kind", timeline.includes("taxa_association"), timeline.slice(0, 260));
    ok("S04.ui_missing_information", /Missing:/.test(timeline) && !/Missing:\s*none reported/.test(timeline));
    ok("S04.ui_clarifying_questions", /Clarifying questions:/.test(timeline) && !/Clarifying questions:\s*none returned/.test(timeline));
    const response = await api(pageA, "POST", "/api/assistant/questions", { question, project: projectId });
    eq("S04.status", response.status, 200);
    associationBrief = response.body;
    eq("S04.question_kind", associationBrief?.question_kind, "taxa_association");
    eq("S04.deterministic", associationBrief?.deterministic, true);
    ok("S04.missing_information", (associationBrief?.missing_information ?? []).length > 0,
      JSON.stringify((associationBrief?.missing_information ?? []).slice(0, 3)));
    ok("S04.clarifying_questions", (associationBrief?.clarifying_questions ?? []).length > 0,
      JSON.stringify((associationBrief?.clarifying_questions ?? []).slice(0, 3)));
    ok("S04.project_evidence", (associationBrief?.evidence?.from_project ?? []).some((item) => item.field === "project.id" && item.value === projectId));
    await reportPage(contextA, "05-question-brief", "M7.22C deterministic question brief",
      { question_kind: associationBrief?.question_kind, deterministic: associationBrief?.deterministic,
        missing_information: associationBrief?.missing_information, clarifying_questions: associationBrief?.clarifying_questions,
        evidence_from_project: associationBrief?.evidence?.from_project }, [
      { name: "question_kind", expected: "taxa_association", actual: associationBrief?.question_kind, pass: associationBrief?.question_kind === "taxa_association" },
      { name: "missing_information", expected: "> 0", actual: (associationBrief?.missing_information ?? []).length,
        pass: (associationBrief?.missing_information ?? []).length > 0 }
    ]);
  });

  await scenario("SHOT-assistant", "Assistant screenshots (3 viewports)", async () => {
    for (const vp of VIEWPORTS) {
      await pageA.setViewportSize({ width: vp.width, height: vp.height });
      await pageA.goto(projectUrl("assistant"));
      await pageA.waitForFunction(() => {
        const input = document.getElementById("wb-assistant-input");
        return input && !input.disabled;
      }, null, { timeout: 30000 });
      if (vp.width < 900) await pageA.click("#wb-tab-assistant-tab");
      await pageA.fill("#wb-assistant-input", "Which taxa are associated with body site in this project?");
      await pageA.click("#wb-assistant-ask");
      await pageA.waitForFunction(() => document.getElementById("wb-assistant-timeline").textContent.includes("Question kind:"), null, { timeout: 30000 });
      await capture(`06-assistant-${vp.name}`, pageA, [
        { name: "assistant_enabled", expected: true, actual: !(await pageA.locator("#wb-assistant-input").isDisabled()),
          pass: !(await pageA.locator("#wb-assistant-input").isDisabled()) },
        { name: "project_context", expected: projectName, actual: await pageA.locator("#wb-ctx-name").innerText(),
          pass: (await pageA.locator("#wb-ctx-name").innerText()).includes(projectName) }
      ], { viewport: { width: vp.width, height: vp.height }, note: `Research assistant at ${vp.name}` });
    }
    await pageA.setViewportSize({ width: 1440, height: 900 });
  });

  // ================================================== 5 / recommendation review
  await scenario("S05", "review deterministic recommendation (no provider generation)", async () => {
    await pageA.goto(projectUrl("assistant"));
    // The orch button starts enabled in HTML; the assistant input starts
    // disabled and is only enabled after loadAssistant() proves human context.
    await pageA.waitForFunction(() => !document.getElementById("wb-assistant-input").disabled, null, { timeout: 30000 });
    await pageA.fill("#wb-orch-question", "Which taxa are associated with body site in this project?");
    await pageA.click("#wb-orch-run");
    // Real server response first; the UI timeline is asserted afterwards but
    // must never abort the scenario (its async render is best-effort evidence).
    const response = await api(pageA, "POST", "/api/assistant/orchestration/reason", {
      question: "Which taxa are associated with body site in this project?", project: projectId, dataset: datasetId
    });
    eq("S05.reason_status", response.status, 503);
    reasonBody = response.body;
    eq("S05.available", reasonBody?.available, false);
    eq("S05.generated", reasonBody?.generated, false);
    eq("S05.generated_section_null", reasonBody?.generated_section, null);
    ok("S05.app_state", Boolean(reasonBody?.app_state) && typeof reasonBody.app_state === "object");
    ok("S05.orchestration_header", typeof response.headers["x-orchestration-error"] === "string",
      response.headers["x-orchestration-error"]);
    const reasonJson = JSON.stringify(reasonBody ?? {});
    ok("S05.notice_no_generation", reasonBody?.generated === false
      && reasonBody?.available === false
      && !/MODEL_ONLY_SENTINEL|generated_text|provider_generated_text/i.test(reasonJson),
      "the server confirms no provider text was generated or returned");
    await pageA.waitForFunction(() => /server\/catalog state|Structured plan failed|Error/.test(
      document.getElementById("wb-assistant-timeline").textContent), null, { timeout: 10000 }).catch(() => {});
    const timeline = await pageA.locator("#wb-assistant-timeline").textContent();
    ok("S05.ui_no_model_text", !timeline.includes("MODEL_ONLY_SENTINEL"), timeline.slice(0, 200));
    ok("S05.ui_server_state_label", /server\/catalog state/i.test(timeline), timeline.slice(0, 420));
    await reportPage(contextA, "07-recommendation", "M7.22C reviewed recommendation (provider disabled)",
      { status: response.status, available: reasonBody?.available, generated: reasonBody?.generated,
        notice: reasonBody?.notice, app_state_keys: Object.keys(reasonBody?.app_state ?? {}),
        orchestration_error: response.headers["x-orchestration-error"] }, [
      { name: "generated", expected: false, actual: reasonBody?.generated, pass: reasonBody?.generated === false },
      { name: "available", expected: false, actual: reasonBody?.available, pass: reasonBody?.available === false }
    ]);
  });

  // ================================================== 6 / structured plan, split
  await scenario("S06", "structured plan fields; association distinct from identification", async () => {
    const associationQ = "Which taxa are associated with body site in this project?";
    const a = await api(pageA, "POST", "/api/assistant/plans", { question: associationQ, project: projectId, dataset: datasetId });
    eq("S06.association_status", a.status, 200);
    associationPlan = a.body;
    eq("S06.association_status_field", associationPlan?.status, "blocked");
    // The real /api/assistant/plans response names missing prerequisites
    // `preconditions` (and step-level `missing_prerequisites` on bound steps).
    for (const field of ["objective", "required_inputs", "method_alternatives", "expected_outputs",
      "preconditions", "limitations"]) {
      const value = associationPlan?.[field];
      const present = Array.isArray(value) ? value.length > 0 : typeof value === "string" && value.length > 0;
      ok(`S06.plan_field_${field}`, present, Array.isArray(value) ? JSON.stringify(value.slice(0, 3)) : String(value).slice(0, 160));
    }
    eq("S06.association_submitted", associationPlan?.execution?.submitted, false);
    ok("S06.no_blastn_step", !(associationPlan?.steps ?? []).some((step) => step.tool_id === "ncbi.blastn"));
    ok("S06.no_blastn_alternative", !(associationPlan?.method_alternatives ?? []).some((alt) => /blastn/i.test(alt.method ?? "")));
    ok("S06.association_note", /association/i.test((associationPlan?.limitations ?? []).join(" ")));

    const identificationQ = "Identify taxa with BLAST using this dataset";
    const i = await api(pageA, "POST", "/api/assistant/plans", { question: identificationQ, project: projectId, dataset: datasetId });
    eq("S06.identification_status", i.status, 200);
    identificationPlan = i.body;
    const blast = (identificationPlan?.steps ?? []).find((step) => step.tool_id === "ncbi.blastn");
    ok("S06.blast_step_present", Boolean(blast), JSON.stringify((identificationPlan?.steps ?? []).map((s) => s.tool_id)));
    eq("S06.blast_consent_required", blast?.consent_required, true);
    eq("S06.blast_external_egress", blast?.external_egress, true);
    eq("S06.identification_submitted", identificationPlan?.execution?.submitted, false);
    ok("S06.kinds_distinct", associationPlan?.status === "blocked" && identificationPlan?.status !== "blocked",
      `association=${associationPlan?.status} identification=${identificationPlan?.status}`);
    await reportPage(contextA, "08-plan", "M7.22C structured analysis plan + question-kind split",
      { association_status: associationPlan?.status, association_objective: associationPlan?.objective,
        association_required_inputs: associationPlan?.required_inputs, association_methods: associationPlan?.method_alternatives,
        association_expected_outputs: associationPlan?.expected_outputs, association_missing: associationPlan?.missing_prerequisites,
        association_limitations: associationPlan?.limitations, identification_blast_step: blast,
        identification_execution: identificationPlan?.execution }, [
      { name: "association_status", expected: "blocked", actual: associationPlan?.status, pass: associationPlan?.status === "blocked" },
      { name: "blast_consent_required", expected: true, actual: blast?.consent_required, pass: blast?.consent_required === true },
      { name: "nothing_submitted", expected: false, actual: associationPlan?.execution?.submitted, pass: associationPlan?.execution?.submitted === false }
    ]);
  });

  // ================================================== 7 / approval + no job
  await scenario("S07", "approval/consent displayed; no job auto-created", async () => {
    await pageA.goto(projectUrl("overview"));
    await pageA.waitForFunction(() => /Journey loaded/.test(document.getElementById("wb-journey-status").textContent), null, { timeout: 30000 });
    const approvalText = await pageA.locator("#wb-journey-approval").innerText();
    ok("S07.ui_explicit_approval", /Explicit human approval is required/.test(approvalText), approvalText.slice(0, 220));
    const dtoResponse = await api(pageA, "GET", `/api/workflow?project=${projectId}`);
    eq("S07.dto_status", dtoResponse.status, 200);
    workflowDto = dtoResponse.body;
    eq("S07.approval_requires_explicit_action", workflowDto?.approval?.requires_explicit_action, true);
    const review = (workflowDto?.steps ?? []).find((step) => step.id === "review_approval");
    eq("S07.review_step_state", review?.state, "requires_approval");
    eq("S07.review_step_requires_approval", review?.requires_approval, true);
    eq("S07.step_order", (workflowDto?.steps ?? []).map((s) => s.id), WORKFLOW_STEPS);
    eq("S07.plan_not_submitted", associationPlan?.execution?.submitted, false);
    ok("S07.reason_no_submission", reasonBody?.generated === false
      && reasonBody?.available === false
      && associationPlan?.execution?.submitted === false);
    const runsAfter = await api(pageA, "GET", `/api/workspace/projects/${projectId}/runs`);
    eq("S07.run_count_unchanged", runsAfter.body?.runs?.length, runsAfterDraft);
    ok("S07.no_succeeded_run", !(runsAfter.body?.runs ?? []).some((run) => run.state === "succeeded"));
    ok("S07.no_job_submissions", obsA.jobSubmissions.length === 0, JSON.stringify(obsA.jobSubmissions));
    const denied = await api(pageA, "POST", "/api/providers/consent", { provider: "galaxy", dataset_id: datasetId, granted: false });
    eq("S07.consent_denied_status", denied.status, 403);
    eq("S07.consent_denied_header", denied.headers["x-governor-reason"], "consent_denied");
    ok("S07.consent_not_granted", denied.body?.consent?.granted !== true);
  });

  // ================================================== 8 / honest execution
  await scenario("S08", "execution honestly unavailable (all providers disabled)", async () => {
    const executionText = await pageA.locator("#wb-journey-execution").innerText();
    const providersText = await pageA.locator("#wb-journey-providers").innerText();
    ok("S08.ui_no_provider", /No execution provider is enabled/.test(executionText), executionText.slice(0, 260));
    ok("S08.ui_enabled_zero", /enabled: 0/.test(providersText), providersText);
    ok("S08.ui_no_progress", !/\b\d{1,3}%\s*(complete|progress)/i.test(executionText + providersText));
    const dto = await api(pageA, "GET", `/api/workflow?project=${projectId}`);
    eq("S08.execution_available", dto.body?.execution?.available, false);
    ok("S08.execution_reason", /no_enabled_execution_provider|dependencies_not_verified/.test(dto.body?.execution?.reason ?? ""),
      dto.body?.execution?.reason);
    eq("S08.providers_all_disabled", dto.body?.execution?.providers?.every((p) => p.enabled === false && p.available === false), true);
    ok("S08.no_job_submitted_notice", /No job is submitted/i.test(dto.body?.execution?.notice ?? ""), dto.body?.execution?.notice?.slice(0, 160));
    eq("S08.no_succeeded_run", (dto.body?.runs ?? []).some((r) => r.state === "succeeded"), false);
  });

  // ================================================== 9-11 / genuine Studio result
  await scenario("S09", "genuine Moving Pictures result verified in Studio", async () => {
    await pageA.goto(studioUrl(), { waitUntil: "networkidle", timeout: 60000 });
    await pageA.waitForFunction(() => document.getElementById("studio-status")?.textContent?.includes("Loaded genuine result"),
      null, { timeout: 30000 });
    const runline = await pageA.locator("#ov-runline").innerText();
    ok("S09.runline_run_id", runline.includes(RUN_ID), runline);
    ok("S09.runline_succeeded", /status succeeded/.test(runline), runline);
    ok("S09.runline_public_dataset", /public dataset/i.test(runline), runline);
    ok("S09.runline_execution_real", /execution real/.test(runline), runline);
    const samples = await pageA.locator("#sb-count").innerText();
    ok("S09.samples_34", samples.includes("Showing 34 of 34"), samples);
    const taxonomy = await pageA.locator("#tx-count").innerText();
    ok("S09.assignments_702", taxonomy.includes("702 assignment"), taxonomy);
    const provenance = await pageA.locator("#ov-provenance").innerText();
    ok("S09.integrity_passed_ui", /Integrity: passed/.test(provenance), provenance.slice(0, 260));
    const svg = await pageA.locator("#bd-chart svg").evaluate((element) => element.textContent);
    ok("S09.pcoa_pc1_ui", svg.includes("PC1 (50.61%"), svg.slice(0, 160));
    ok("S09.pcoa_pc2_ui", svg.includes("PC2 (34.49%"), svg.slice(0, 160));
    const bodyText = await pageA.locator("body").innerText();
    ok("S09.pcoa_pc3_ui", /PC3 14\.90%/.test(bodyText), bodyText.match(/Variance explained:[^\n]*/)?.[0] ?? bodyText.slice(0, 160));
    const evidence = await api(pageA, "GET", `/api/ai/workflows/microbiome/result?run_id=${RUN_ID}`);
    eq("S09.evidence_status", evidence.status, 200);
    eq("S09.evidence_header", evidence.headers["x-m7-16-evidence"], "genuine-readonly-snapshot");
    studioEvidence = evidence.body;
    eq("S09.run_id", studioEvidence?.run_id, RUN_ID);
    eq("S09.status_field", studioEvidence?.status, "succeeded");
    eq("S09.execution_mode", studioEvidence?.execution_mode, "real");
    eq("S09.samples", studioEvidence?.asv?.sample_count, 34);
    eq("S09.features", studioEvidence?.asv?.feature_count, 702);
    eq("S09.reads", studioEvidence?.asv?.total_assignable_reads, 134820);
    eq("S09.beta_metric", studioEvidence?.beta?.metric, "bray_curtis");
    eq("S09.pc1", studioEvidence?.pcoa?.variance_explained?.PC1, 0.506088);
    eq("S09.pc2", studioEvidence?.pcoa?.variance_explained?.PC2, 0.344931);
    eq("S09.pc3", studioEvidence?.pcoa?.variance_explained?.PC3, 0.148981);
    eq("S09.integrity_valid", studioEvidence?.integrity?.valid, true);
    eq("S09.input_mode", studioEvidence?.input?.mode, "public");
    ok("S09.no_external_requests", obsA.external.length === 0, JSON.stringify(obsA.external));
    ok("S09.no_page_errors", obsA.pageErrors.length === 0, JSON.stringify(obsA.pageErrors));
    ok("S09.no_new_job_submitted", obsA.jobSubmissions.length === 0, JSON.stringify({ job_submissions: obsA.jobSubmissions, plan_proposals: obsA.mutating }));
    recoveredValues = {
      run_id: studioEvidence?.run_id, samples: studioEvidence?.asv?.sample_count,
      features: studioEvidence?.asv?.feature_count, reads: studioEvidence?.asv?.total_assignable_reads,
      beta_metric: studioEvidence?.beta?.metric,
      PC1: studioEvidence?.pcoa?.variance_explained?.PC1,
      PC2: studioEvidence?.pcoa?.variance_explained?.PC2,
      PC3: studioEvidence?.pcoa?.variance_explained?.PC3,
      integrity_valid: studioEvidence?.integrity?.valid,
      evidence_header: evidence.headers["x-m7-16-evidence"]
    };
    await reportPage(contextA, "09-genuine-result", "M7.22C genuine stored result values",
      { ...recoveredValues, runline, samples_ui: samples, taxonomy_ui: taxonomy, provenance_ui: provenance }, [
      { name: "samples", expected: 34, actual: studioEvidence?.asv?.sample_count, pass: studioEvidence?.asv?.sample_count === 34 },
      { name: "beta_metric", expected: "bray_curtis", actual: studioEvidence?.beta?.metric, pass: studioEvidence?.beta?.metric === "bray_curtis" },
      { name: "integrity_valid", expected: true, actual: studioEvidence?.integrity?.valid, pass: studioEvidence?.integrity?.valid === true }
    ]);
  });

  await scenario("SHOT-studio", "Results Studio screenshots (3 viewports)", async () => {
    for (const vp of VIEWPORTS) {
      await pageA.setViewportSize({ width: vp.width, height: vp.height });
      await pageA.goto(studioUrl(), { waitUntil: "networkidle", timeout: 60000 });
      await pageA.waitForFunction(() => document.getElementById("studio-status")?.textContent?.includes("Loaded genuine result"),
        null, { timeout: 30000 });
      await capture(`10-studio-${vp.name}`, pageA, [
        { name: "run_id", expected: RUN_ID, actual: RUN_ID, pass: (await pageA.locator("#ov-runline").innerText()).includes(RUN_ID) },
        { name: "samples", expected: "Showing 34 of 34", actual: await pageA.locator("#sb-count").innerText(),
          pass: (await pageA.locator("#sb-count").innerText()).includes("Showing 34 of 34") }
      ], { viewport: { width: vp.width, height: vp.height }, note: `Microbiome Results Studio at ${vp.name}` });
    }
    await pageA.setViewportSize({ width: 1440, height: 900 });
  });

  // ================================================== 12 / real download
  await scenario("S10", "real feature-table.tsv download verified", async () => {
    await pageA.goto(studioUrl(), { waitUntil: "networkidle", timeout: 60000 });
    await pageA.waitForFunction(() => document.getElementById("studio-status")?.textContent?.includes("Loaded genuine result"),
      null, { timeout: 30000 });
    const [download] = await Promise.all([
      pageA.waitForEvent("download", { timeout: 30000 }),
      pageA.locator("#ex-list .export-item", { hasText: "feature-table.tsv" }).locator("button").click()
    ]);
    const savePath = join(tmpdir(), `m722c-feature-table-${STAMP}.tsv`);
    await download.saveAs(savePath);
    const bytes = readFileSync(savePath);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const firstLine = bytes.toString("utf8").split("\n")[0].replace(/\r$/, "");
    downloadInfo = {
      filename: download.suggestedFilename(), bytes: bytes.length, sha256: sha,
      first_line: firstLine, first_line_columns: firstLine.split("\t").length, saved_to: savePath
    };
    ok("S10.download_occurred", Boolean(download), JSON.stringify({ filename: downloadInfo.filename }));
    eq("S10.filename", downloadInfo.filename, "feature-table.tsv");
    eq("S10.byte_count", bytes.length, EXPECTED_BYTES);
    eq("S10.sha256", sha, EXPECTED_SHA);
    ok("S10.first_line_header", firstLine.startsWith("#OTU ID") && firstLine.includes("L1S105"), firstLine.slice(0, 120));
    eq("S10.first_line_columns", downloadInfo.first_line_columns, 35);
    await reportPage(contextA, "11-download", "M7.22C real browser download verification", downloadInfo, [
      { name: "filename", expected: "feature-table.tsv", actual: downloadInfo.filename, pass: downloadInfo.filename === "feature-table.tsv" },
      { name: "bytes", expected: EXPECTED_BYTES, actual: bytes.length, pass: bytes.length === EXPECTED_BYTES },
      { name: "sha256", expected: EXPECTED_SHA, actual: sha, pass: sha === EXPECTED_SHA }
    ]);
  });

  // ================================================== 13 / deep link + re-fetch
  await scenario("S11", "return, refresh, deep link preserved, /api/workflow re-fetched", async () => {
    const allWorkflowViews = await wfA.views();
    const before = allWorkflowViews.filter((r) => r.query.includes(`project=${projectId}`)).length;
    await pageA.goto(projectUrl("assistant"), { waitUntil: "networkidle", timeout: 60000 });
    await pageA.waitForFunction((id) => document.getElementById("wb-view-meta").textContent.includes(id)
      && /Journey loaded/.test(document.getElementById("wb-journey-status").textContent), projectId, { timeout: 30000 });
    const url = new URL(pageA.url());
    eq("S11.deep_link_project", url.searchParams.get("project"), projectId);
    eq("S11.deep_link_view", url.searchParams.get("view"), "assistant");
    await pageA.reload({ waitUntil: "networkidle" });
    await pageA.waitForFunction((id) => document.getElementById("wb-view-meta").textContent.includes(id)
      && /Journey loaded/.test(document.getElementById("wb-journey-status").textContent), projectId, { timeout: 30000 });
    const after = (await wfA.views()).filter((r) => r.query.includes(`project=${projectId}`));
    ok("S11.workflow_refetched", after.length > before, `before=${before} after=${after.length}`);
    const withProject = after.find((r) => r.query.includes(`project=${projectId}`) && r.hasCredentials);
    ok("S11.same_origin_credentials", Boolean(withProject), JSON.stringify(after.slice(-2)));
    ok("S11.cookie_sent", Boolean(withProject?.cookieNames?.length), JSON.stringify(withProject?.cookieNames ?? []));
    ok("S11.no_operator_token", withProject?.hasAgentToken === false, String(withProject?.hasAgentToken));
    ok("S11.same_origin", withProject?.sameOrigin === true, JSON.stringify({ origin: withProject?.origin, page: pageA.url() }));
    ok("S11.workflow_200", wfA.responses.some((r) => r.status === 200 && r.query.includes(`project=${projectId}`)),
      JSON.stringify(wfA.responses.slice(-3)));
    sessionProof.workflow_requests = after;
    // Owner-scoped recovery of previous work / report state.
    const project = await api(pageA, "GET", `/api/workspace/projects/${projectId}`);
    eq("S11.owner_project_status", project.status, 200);
    eq("S11.owner_project_id", project.body?.project?.id, projectId);
    const datasets = await api(pageA, "GET", `/api/workspace/projects/${projectId}/datasets`);
    eq("S11.owner_datasets_status", datasets.status, 200);
    ok("S11.owner_dataset_present", (datasets.body?.datasets ?? []).some((d) => d.id === datasetId));
    const runs = await api(pageA, "GET", `/api/workspace/projects/${projectId}/runs`);
    eq("S11.owner_runs_status", runs.status, 200);
    ok("S11.owner_run_present", (runs.body?.runs ?? []).some((r) => r.id === runId));
    const report = await api(pageA, "GET", `/api/workspace/runs/${runId}/report`);
    ok("S11.report_honestly_absent", [403, 404].includes(report.status), String(report.status));
    const recovery = await api(pageA, "GET", `/api/ai/runs/${RUN_ID}/recovery`);
    eq("S11.recovery_status", recovery.status, 200);
    eq("S11.recovery_header", recovery.headers["x-m7-16-evidence"], "genuine-readonly-snapshot");
    eq("S11.recovery_run_id", recovery.body?.run_id, RUN_ID);
    eq("S11.recovery_execution_mode", recovery.body?.execution_mode, "real");
    await reportPage(contextA, "12-recovery", "M7.22C post-refresh recovery (owner-scoped)",
      { deep_link: url.search, workflow_requests_after_refresh: after.length,
        workflow_request_sample: withProject, owner_project_id: project.body?.project?.id,
        dataset_count: datasets.body?.datasets?.length, run_count: runs.body?.runs?.length,
        report_status: report.status, recovery_run_id: recovery.body?.run_id,
        recovery_execution_mode: recovery.body?.execution_mode }, [
      { name: "deep_link_project", expected: projectId, actual: url.searchParams.get("project"), pass: url.searchParams.get("project") === projectId },
      { name: "workflow_refetched", expected: true, actual: after.length > before, pass: after.length > before },
      { name: "same_origin_credentials", expected: true, actual: Boolean(withProject?.hasCredentials), pass: Boolean(withProject?.hasCredentials) }
    ]);
  });

  // ================================================== EDGECASES
  await scenario("E01", "invalid project id => neutral error, no context leak", async () => {
    const bad = await api(pageA, "GET", "/api/workflow?project=proj_zzzz");
    ok("E01.status_neutral", [400, 403, 404].includes(bad.status), String(bad.status));
    ok("E01.no_project_leak", !bad.text.includes(projectId) && !bad.text.includes(projectName), bad.text.slice(0, 200));
    ok("E01.no_email_leak", !bad.text.includes(EMAIL_A));
    await pageA.goto(`${BASE}/workbench.html?project=proj_zzzz`);
    await pageA.waitForFunction(() => !document.getElementById("wb-home").hidden, null, { timeout: 30000 });
    const statusText = await pageA.locator("#wb-status").innerText();
    const homeVisible = !(await pageA.locator("#wb-home").isHidden());
    const projectHidden = await pageA.locator("#wb-project").isHidden();
    const detailName = await pageA.locator("#wb-view-name").innerText();
    const journeyStatus = await pageA.locator("#wb-journey-status").innerText();
    // The authenticated home roster may legitimately still list this owner's
    // project. Neutrality means the malformed hint did not open project detail
    // or load any project-specific journey/context; an empty status line is OK.
    const statusNeutral = !statusText.trim() || /not found|invalid|unavailable/i.test(statusText);
    ok("E01.ui_neutral", homeVisible && projectHidden
      && !detailName.includes(projectName)
      && !journeyStatus.includes("Journey loaded")
      && statusNeutral,
      `status=${statusText.slice(0, 160)} homeVisible=${homeVisible} projectHidden=${projectHidden} journey=${journeyStatus.slice(0, 80)}`);
    ok("E01.ui_no_context", !(await pageA.locator("#wb-view-name").innerText()).includes(projectName));
    ok("E01.project_section_hidden", await pageA.locator("#wb-project").isHidden());
  });

  await scenario("E02", "private-run authorization: denied, demo NOT substituted", async () => {
    // (a) REAL HTTP: a run id not owned by the signed-in researcher is denied
    // by the live recovery endpoint and never replaced by the labelled demo.
    const foreign = await api(pageA, "GET", `/api/ai/runs/${PRIVATE_RUN}/recovery`);
    ok("E02.http_denied", [403, 404].includes(foreign.status), String(foreign.status));
    ok("E02.http_no_demo_substitution", !foreign.text.includes(RUN_ID) && !foreign.text.includes("134820"),
      foreign.text.slice(0, 200));
    // (b) REAL handler, fake D1: explicit owner vs foreign-owner boundary.
    const fixture = () => createFakeD1AI({
      projects: [], datasets: [], workspace_runs: [],
      jobs: [
        { public_id: RUN_ID, plan_id: "plan_c3a2d99e94d498c4", step_id: "step_1", status: "succeeded",
          tool_id: "microbiome-worker", params_json: "{}", inputs_json: "{}", consent_json: "{}",
          backend: "local", execution_mode: "real", created_at: "2026-11-30T00:00:00.000Z", result_json: null },
        { public_id: PRIVATE_RUN, plan_id: "plan_1111111111111111", step_id: "step_1", status: "draft",
          tool_id: "microbiome-worker", params_json: "{}", inputs_json: "{}", consent_json: "{}",
          backend: "local", execution_mode: "real", created_at: "2026-11-30T00:00:00.000Z", result_json: null }
      ],
      microbiome_run_ownership: [
        { run_id: RUN_ID, owner: null, project_id: null, is_demo: 1 },
        { run_id: PRIVATE_RUN, owner: null, project_id: null, is_demo: 0 }
      ]
    });
    const fixtureA = fixture();
    const fixtureB = fixture();
    const envA = mockAIEnv(fixtureA.db, TOKEN_A);
    const envB = mockAIEnv(fixtureB.db, TOKEN_A);
    const sessionA = await humanSession(envA, { origin: "https://m722c.test", label: "m722c-recovery-A" });
    const sessionB = await humanSession(envB, { origin: "https://m722c.test", label: "m722c-recovery-B" });
    ok("E02.two_owners", sessionA.owner !== sessionB.owner, `${sessionA.owner} vs ${sessionB.owner}`);
    for (const state of [fixtureA.state, fixtureB.state]) {
      state.tables.microbiome_run_ownership.find((r) => r.run_id === PRIVATE_RUN).owner = sessionA.owner;
    }
    const fetchWorker = createFetch(handlers);
    const req = (id, session) => new Request(`https://m722c.test/api/ai/runs/${id}/recovery`, { headers: humanHeaders(session) });
    const ownerRead = await fetchWorker(req(PRIVATE_RUN, sessionA), envA, {});
    eq("E02.owner_allowed", ownerRead.status, 200);
    const foreignRead = await fetchWorker(req(PRIVATE_RUN, sessionB), envB, {});
    eq("E02.foreign_denied", foreignRead.status, 403);
    eq("E02.denial_code", (await foreignRead.json()).code, "no_access");
    const demoRead = await fetchWorker(req(RUN_ID, sessionB), envB, {});
    eq("E02.demo_still_available", demoRead.status, 200);
  });

  await scenario("E03", "unavailable providers: actionable + honest (no fake progress)", async () => {
    const dto = await api(pageA, "GET", "/api/workflow?project=proj_zzzz");
    ok("E03.unavailable_state_reported", [400, 403, 404].includes(dto.status), String(dto.status));
    await pageA.goto(projectUrl("overview"));
    await pageA.waitForFunction(() => /Journey loaded/.test(document.getElementById("wb-journey-status").textContent), null, { timeout: 30000 });
    const executionText = await pageA.locator("#wb-journey-execution").innerText();
    ok("E03.actionable_text", /review provider configuration/i.test(executionText), executionText.slice(0, 260));
    ok("E03.no_percent", !/\b\d{1,3}%\s*(complete|progress)/i.test(executionText));
    const linkCount = await pageA.locator("#wb-journey-approval-links a").count();
    ok("E03.next_action_link", linkCount > 0, String(linkCount));
  });

  await scenario("E04", "empty dataset project => honest empty state", async () => {
    const created = await api(pageA, "POST", "/api/workspace/projects", {
      name: `M7.22C empty ${STAMP}`, description: "no datasets", scientific_objective: "empty state", status: "active"
    });
    ok("E04.create_status", [200, 201].includes(created.status), String(created.status));
    const emptyId = created.body?.project?.id;
    await pageA.goto(`${BASE}/workbench.html?project=${emptyId}&view=datasets`);
    await pageA.waitForFunction((id) => document.getElementById("wb-view-meta").textContent.includes(id), emptyId, { timeout: 30000 });
    const emptyText = await pageA.locator("#wb-datasets-body").innerText();
    ok("E04.honest_empty_datasets", /No dataset metadata registered in this project/.test(emptyText), emptyText.slice(0, 180));
    const dto = await api(pageA, "GET", `/api/workflow?project=${emptyId}`);
    eq("E04.dto_status", dto.status, 200);
    eq("E04.dto_datasets_empty", (dto.body?.datasets ?? []).length, 0);
    await reportPage(contextA, "13-empty-state", "M7.22C empty dataset project (honest state)",
      { project_id: emptyId, datasets_ui: emptyText, dataset_count_dto: (dto.body?.datasets ?? []).length }, [
      { name: "empty_datasets_ui", expected: true, actual: /No dataset metadata registered/.test(emptyText),
        pass: /No dataset metadata registered/.test(emptyText) },
      { name: "dataset_count_dto", expected: 0, actual: (dto.body?.datasets ?? []).length, pass: (dto.body?.datasets ?? []).length === 0 }
    ]);
  });

  await scenario("S13", "microbiome bundle registers atomically from local file metadata", async () => {
    await pageA.goto(projectUrl("datasets"), { waitUntil: "networkidle", timeout: 60000 });
    await pageA.waitForFunction((id) => document.getElementById("wb-view-meta").textContent.includes(id),
      projectId, { timeout: 30000 });
    await pageA.locator("#wb-microbiome-bundle-details").evaluate((element) => { element.open = true; });
    await pageA.waitForFunction(() => !document.getElementById("wb-mb-register-bundle").disabled, null, { timeout: 30000 });

    const bundlePosts = [];
    const captureBundlePost = (request) => {
      const url = new URL(request.url());
      if (request.method() === "POST" && url.pathname === "/api/workspace/projects/" + projectId + "/datasets") {
        bundlePosts.push(request);
      }
    };
    pageA.on("request", captureBundlePost);
    const fixtureFiles = [
      { selector: "#wb-mb-reads", name: "journey-reads.fastq", body: "@read1\nACGTACGT\n+\n!!!!!!!!\n" },
      { selector: "#wb-mb-barcodes", name: "journey-barcodes.fastq", body: "@barcode1\nACGT\n+\n!!!!\n" },
      { selector: "#wb-mb-metadata", name: "journey-samples.tsv", body: "sample_id\tgroup\nS1\tcontrol\n" }
    ];
    for (const file of fixtureFiles) {
      await pageA.locator(file.selector).setInputFiles({
        name: file.name, mimeType: "text/plain", buffer: Buffer.from(file.body, "utf8")
      });
    }
    await pageA.click("#wb-mb-register-bundle");
    await pageA.waitForFunction(() => /Microbiome bundle registered \(3\/3 metadata records\)/.test(
      document.getElementById("wb-status").textContent), null, { timeout: 30000 });
    pageA.off("request", captureBundlePost);

    eq("S13.one_post_request", bundlePosts.length, 1);
    const postedText = bundlePosts[0]?.postData() ?? "";
    const posted = postedText ? JSON.parse(postedText) : {};
    eq("S13.payload_roles", (posted.datasets ?? []).map((item) => item.role), ["reads", "barcodes", "metadata"]);
    ok("S13.metadata_only_payload", !fixtureFiles.some((file) => postedText.includes(file.body)),
      "file contents never leave the browser; only filename, size, checksum and format are posted");
    ok("S13.no_upload_fields", !(posted.datasets ?? []).some((item) =>
      ["fasta", "sequence", "content", "file", "url", "download_url"].some((key) => Object.hasOwn(item, key))),
    JSON.stringify(posted.datasets ?? []).slice(0, 240));

    const listed = await api(pageA, "GET", "/api/workspace/projects/" + projectId + "/datasets");
    eq("S13.list_status", listed.status, 200);
    const registered = (listed.body?.datasets ?? []).filter((item) =>
      String(item.source ?? "").startsWith("workbench-microbiome-bundle:"));
    eq("S13.registered_role_count", registered.length, 3);
    ok("S13.roles_are_unvalidated", registered.every((item) => item.validation_state === "unvalidated"),
      JSON.stringify(registered.map((item) => ({ name: item.filename, state: item.validation_state }))));
    ok("S13.storage_metadata_only", registered.every((item) =>
      item.storage_ref === "metadata-only://none" && item.fasta_text_present === false),
    JSON.stringify(registered.map((item) => ({ name: item.filename, storage: item.storage_ref }))));
    ok("S13.no_workbench_job_submission", obsA.jobSubmissions.length === 0, JSON.stringify(obsA.jobSubmissions));
    await reportPage(contextA, "16-bundle-registration", "M7.22C atomic microbiome metadata bundle registration",
      { request_count: bundlePosts.length, roles: (posted.datasets ?? []).map((item) => item.role),
        registered: registered.map((item) => ({ filename: item.filename, source: item.source, state: item.validation_state })),
        raw_bytes_sent: false, workbench_workflow_job_submissions: obsA.jobSubmissions.length }, [
      { name: "one_atomic_post", expected: 1, actual: bundlePosts.length, pass: bundlePosts.length === 1 },
      { name: "three_role_records", expected: 3, actual: registered.length, pass: registered.length === 3 },
      { name: "no_file_bytes_sent", expected: false, actual: fixtureFiles.some((file) => postedText.includes(file.body)),
        pass: !fixtureFiles.some((file) => postedText.includes(file.body)) }
    ]);
  });

  await scenario("E05", "cross-user project access (second researcher) => cannot see A's project", async () => {
    const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const pageB = await contextB.newPage();
    const obsB = observe(pageB);
    await pageB.goto(`${BASE}/workbench.html`);
    await openAccess(pageB);
    await pageB.waitForSelector("#wb-session-identity");
    await pageB.fill("#wb-auth-email", EMAIL_B);
    await pageB.fill("#wb-auth-name", "M7.22C Researcher B");
    await pageB.fill("#wb-auth-password", PASSWORD);
    await pageB.click("#wb-auth-signup");
    await pageB.waitForFunction((email) => document.getElementById("wb-session-identity").textContent.includes(email), EMAIL_B);
    const denied = await api(pageB, "GET", `/api/workflow?project=${projectId}`);
    eq("E05.workflow_denied", denied.status, 404);
    ok("E05.no_id_leak", !denied.text.includes(projectId), denied.text.slice(0, 200));
    ok("E05.no_name_leak", !denied.text.includes(projectName));
    const direct = await api(pageB, "GET", `/api/workspace/projects/${projectId}`);
    ok("E05.direct_denied", [403, 404].includes(direct.status), String(direct.status));
    await pageB.goto(`${BASE}/workbench.html?project=${projectId}&view=overview`);
    await openAccess(pageB);
    await pageB.waitForFunction(() => !document.getElementById("wb-home").hidden, null, { timeout: 30000 });
    const statusB = await pageB.locator("#wb-status").innerText();
    const bodyB = await pageB.locator("body").innerText();
    ok("E05.ui_no_foreign_project", !bodyB.includes(projectName) && !bodyB.includes(projectId)
      && !/Journey loaded from the read-only/.test(bodyB), `status=${statusB.slice(0, 160)}`);
    ok("E05.project_section_hidden", await pageB.locator("#wb-project").isHidden());
    await pageB.waitForFunction((email) => document.getElementById("wb-session-identity").textContent.includes(email),
      EMAIL_B, { timeout: 15000 }).catch(() => {});
    const identityB = await pageB.locator("#wb-session-identity").textContent();
    const serverSessionB = await api(pageB, "GET", "/api/auth/get-session");
    ok("E05.server_session_still_valid", serverSessionB.status === 200 && Boolean(serverSessionB.body?.user),
      `${serverSessionB.status} ${JSON.stringify(serverSessionB.body).slice(0, 240)}`);
    ok("E05.ui_identity_is_B", identityB.includes(EMAIL_B), identityB.slice(0, 200));
    ok("E05.no_external_requests_B", obsB.external.length === 0, JSON.stringify(obsB.external));
    await reportPage(contextB, "14-cross-user", "M7.22C cross-user boundary (second verified researcher)",
      { researcher: EMAIL_B, workflow_status: denied.status, workflow_body: denied.body,
        direct_project_status: direct.status, foreign_project_id_absent: !denied.text.includes(projectId) }, [
      { name: "workflow_status", expected: 404, actual: denied.status, pass: denied.status === 404 },
      { name: "foreign_id_absent", expected: true, actual: !denied.text.includes(projectId), pass: !denied.text.includes(projectId) }
    ]);
    await contextB.close();
  });

  // ================================================== 14 / sign-out + denial
  await scenario("S12", "sign-out clears cookie; protected endpoints denied", async () => {
    await pageA.goto(`${BASE}/workbench.html?project=${projectId}&view=overview`);
    await openAccess(pageA);
    await pageA.waitForFunction((email) => document.getElementById("wb-session-identity").textContent.includes(email), EMAIL_A);
    await pageA.click("#wb-auth-signout");
    await pageA.waitForFunction(() => document.getElementById("wb-session-identity").textContent.includes("Not signed in"));
    const session = await api(pageA, "GET", "/api/auth/get-session");
    eq("S12.session_after_signout", session.body, null);
    const workflow = await api(pageA, "GET", "/api/workflow");
    eq("S12.workflow_after_signout", workflow.status, 401);
    const question = await api(pageA, "POST", "/api/assistant/questions", { question: "Which taxa are associated with body site?", project: projectId });
    eq("S12.question_after_signout", question.status, 401);
    ok("S12.no_verified_label", !(await pageA.locator("#wb-mode-label").innerText()).includes("server-verified researcher session"));
    await capture("15-signed-out", pageA, [
      { name: "session_after_signout", expected: null, actual: session.body, pass: session.body === null },
      { name: "workflow_after_signout", expected: 401, actual: workflow.status, pass: workflow.status === 401 }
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
const expectedGenuine = {
  run_id: RUN_ID, samples: 34, features: 702, reads: 134820, beta_metric: "bray_curtis",
  PC1: 0.506088, PC2: 0.344931, PC3: 0.148981, integrity_valid: true
};
const summary = {
  generated_at: new Date().toISOString(),
  runtime_started: runtime.started,
  runtime_state_dir: process.env.M722B_STATE_DIR ?? null,
  totals: { assertions: findings.length, pass: findings.length - failed.length, fail: failed.length },
  scenarios,
  findings,
  screenshots,
  session_proof: sessionProof,
  genuine_values: { expected: expectedGenuine, observed: recoveredValues },
  download: downloadInfo,
  limitations: [
    "The QA evidence shim serves the genuine read-only Moving Pictures snapshot for the demo run id; no new scientific job was submitted.",
    "The private-run owner/foreign-owner 403 is verified with the real recovery handler over a fake D1 fixture (same technique as M7.22B); the live HTTP check uses an unowned run id and expects 404.",
    "Report access for the freshly created draft run is honestly absent (no report exists); no report was fabricated.",
    "Screenshots were captured in the same authenticated browser context after the continuous journey assertions, re-navigating to the same deep links for each viewport.",
    "The Workbench microbiome bundle check uses synthetic local files, posts metadata only in one atomic D1 batch, and submits no scientific job."
  ],
  failed_findings: failed
};
writeFileSync(join(OUT, "results.json"), JSON.stringify(summary, null, 2));
console.log(`\nM7.22C E2E: ${scenarios.filter((s) => s.failed === 0).length}/${scenarios.length} scenarios passed; ` +
  `${findings.length - failed.length}/${findings.length} assertions passed; ${failed.length} failed.`);
console.log(`Evidence: ${OUT}`);
if (failed.length) {
  for (const finding of failed) console.log(`  FAILED ${finding.name} :: ${finding.detail}`);
  process.exitCode = 1;
}
