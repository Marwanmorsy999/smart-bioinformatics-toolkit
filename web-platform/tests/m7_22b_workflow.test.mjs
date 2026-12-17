// M7.22b workflow integration tests. Offline only: metadata-driven fake D1,
// in-process Better Auth human sessions, no provider/network call, no job.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createFetch, handlers, ROUTES } from "../worker.js";
import {
  buildWorkflowJourney, STEP_IDS, PUBLIC_DEMO_RUN_ID
} from "../functions/api/workflow/_lib.js";
import { SQL } from "../functions/api/ai/_lib.js";
import { onQuestion, onPlan } from "../functions/api/assistant/research.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { TOKEN_A } from "./helpers/workspace.mjs";
import { humanSession, humanHeaders } from "./helpers/human-session.js";

const BASE = "https://m722b.test";
const workerFetch = createFetch(handlers);

function get(path, headers = {}) {
  return new Request(`${BASE}${path}`, { headers });
}

function postJson(path, payload, headers = {}) {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload)
  });
}

async function freshEnv() {
  const { db, state } = createFakeD1AI({ projects: [], datasets: [], workspace_runs: [] });
  return { env: mockAIEnv(db, TOKEN_A), state, db };
}

async function seededHumanEnv(label) {
  const { env, state } = await freshEnv();
  const session = await humanSession(env, { origin: BASE, label });
  const projectId = "proj_aaaaaaaaaaaaaaaa";
  const datasetId = "ds_aaaaaaaaaaaaaaaa";
  state.tables.projects.push({
    public_id: projectId, name: "Body-site study", owner: session.owner, settings_json: "{}",
    created_at: "2026-11-29T00:00:00.000Z", description: "Gut and skin",
    scientific_objective: "Compare body sites", status: "active", updated_at: null
  });
  state.tables.datasets.push({
    public_id: datasetId, project_id: projectId, filename: "moving-pictures.fastq.gz",
    sha256: "c".repeat(64), size_bytes: 88, mime: null, storage_ref: "r2://private-bucket",
    fasta_text: "ACGT_SUPER_SECRET_BYTES", created_at: "2026-11-29T00:00:00.000Z",
    file_format: "fastq", source: "metadata-import", validation_state: "warn",
    provider_history_ref: null, uploaded_at: null, owner: session.owner, is_demo: 0
  });
  return { env, state, session, projectId, datasetId };
}

// ------------------------------------------------------------------ 1 / auth

test("anonymous GET is 401; operator token GET is 200 with operator_token access", async (t) => {
  const { env } = await freshEnv();
  const anonymous = await workerFetch(get("/api/workflow"), env, {});
  assert.equal(anonymous.status, 401);

  if (!env.AI_AGENT_TOKEN) {
    t.skip("AI_AGENT_TOKEN is not configured in the fixture env");
    return;
  }
  const response = await workerFetch(get("/api/workflow", { "X-Agent-Token": env.AI_AGENT_TOKEN }), env, {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.access, "operator_token");
  assert.equal(body.workflow_version, "1.0.0-m7.22b");
  assert.equal(body.steps.length, 8);
});

// ------------------------------------------------------ 2 / empty human view

test("human session with no project: 8 steps, needs_input, no generated content", async () => {
  const { env } = await freshEnv();
  const session = await humanSession(env, { origin: BASE, label: "m722b-empty" });
  const response = await workerFetch(get("/api/workflow", humanHeaders(session)), env, {});
  assert.equal(response.status, 200);
  const body = await response.json();

  assert.equal(body.access, "human_session");
  assert.deepEqual(body.projects, []);
  assert.equal(body.project, null);
  assert.deepEqual(body.datasets, []);
  assert.deepEqual(body.runs, []);
  assert.equal(body.steps.length, 8);
  assert.deepEqual(body.steps.map((step) => step.id), [...STEP_IDS]);
  assert.equal(body.steps[0].state, "needs_input");
  assert.equal(body.steps[1].state, "needs_input");
  assert.equal(body.steps[4].state, "requires_approval");
  assert.equal(body.steps[5].state, "unavailable");
  assert.equal(body.steps[6].state, "verify_with_studio");
  assert.equal(body.ai.available, false);
  assert.equal(body.ai.generated, false);
  assert.equal(body.execution.available, false);
  assert.equal(Object.hasOwn(body, "generated"), false);
});

// -------------------------------------------- 3 / real owner-scoped creation

test("created project, dataset and run appear with honest metadata-only fields", async () => {
  const { env, state } = await freshEnv();
  const session = await humanSession(env, { origin: BASE, label: "m722b-seeded" });
  const headers = humanHeaders(session);

  const projectResponse = await workerFetch(postJson("/api/workspace/projects", {
    name: "Seeded study", scientific_objective: "Compare body sites", status: "active"
  }, headers), env, {});
  if (projectResponse.status !== 201) assert.fail(await projectResponse.text());
  const projectId = (await projectResponse.json()).project.id;

  const datasetResponse = await workerFetch(postJson(`/api/workspace/projects/${projectId}/datasets`, {
    filename: "samples.fastq.gz", sha256: "a".repeat(64), size_bytes: 128,
    file_format: "fastq", source: "metadata-import", validation_state: "passed"
  }, headers), env, {});
  if (datasetResponse.status !== 201) assert.fail(await datasetResponse.text());
  const datasetId = (await datasetResponse.json()).dataset.id;

  const runResponse = await workerFetch(postJson(`/api/workspace/projects/${projectId}/runs`, {
    workflow_id: "16s-rrna-identification", dataset_ids: [datasetId], params: {},
    objective: "descriptive"
  }, headers), env, {});
  if (runResponse.status !== 201) assert.fail(await runResponse.text());
  const runId = (await runResponse.json()).run.id;

  const response = await workerFetch(get(`/api/workflow?project=${projectId}`, headers), env, {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.project.id, projectId);
  assert.equal(body.project.dataset_count, 1);
  assert.equal(body.project.run_count, 1);
  assert.equal(body.projects.length, 1);
  assert.equal(body.datasets[0].id, datasetId);
  assert.equal(body.datasets[0].validation_state, "passed");
  assert.equal(body.datasets[0].availability, "metadata_only");
  assert.equal(body.datasets[0].storage_policy, "metadata-only");
  assert.equal(body.runs[0].id, runId);
  assert.equal(body.projects[0].dataset_count, 1);

  const text = JSON.stringify(body);
  for (const forbidden of ["a".repeat(64), "metadata-only://", "r2://", "ACGT", "owner_", "usr_", "fasta_text"]) {
    assert.equal(text.includes(forbidden), false, `workflow DTO leaked ${forbidden}`);
  }

  // The four workflow reads are all owner-pinned SQL statements.
  const ownerPinned = new Set([
    SQL.listProjectsByOwner, SQL.getWorkspaceProject,
    SQL.listDatasetsForProject, SQL.listRunsForProject
  ]);
  const workflowCalls = state.calls.filter((call) => call.kind === "all" && ownerPinned.has(call.sql));
  assert.ok(workflowCalls.length >= 4);
  for (const call of workflowCalls) {
    assert.ok(call.values.includes(session.owner), `unpinned read: ${call.sql}`);
  }
});

// ---------------------------------------------------------- 4 / cross owner

test("a foreign project id is a neutral 404 with no existence leak", async () => {
  const { env } = await freshEnv();
  const created = await workerFetch(postJson("/api/workspace/projects", {
    name: "Private study", status: "active"
  }, { "X-Agent-Token": TOKEN_A }), env, {});
  if (created.status !== 201) assert.fail(await created.text());
  const projectId = (await created.json()).project.id;

  const session = await humanSession(env, { origin: BASE, label: "m722b-cross-owner" });
  const response = await workerFetch(get(`/api/workflow?project=${projectId}`, humanHeaders(session)), env, {});
  assert.equal(response.status, 404);
  const text = await response.text();
  assert.match(text, /Project not found/i);
  assert.equal(text.includes(projectId), false);
});

// ----------------------------------------------------- 5 / param and method

test("invalid ids are 400 and non-GET methods are 405 while OPTIONS is preflight", async () => {
  const { env } = await freshEnv();
  const headers = { "X-Agent-Token": TOKEN_A };
  for (const query of ["?project=proj_bad", "?dataset=ds_bad", "?run=job_bad", "?project="]) {
    const response = await workerFetch(get(`/api/workflow${query}`, headers), env, {});
    assert.equal(response.status, 400, query);
  }
  const wrongMethod = await workerFetch(new Request(`${BASE}/api/workflow`, {
    method: "POST", headers
  }), env, {});
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "GET");

  const preflight = await workerFetch(new Request(`${BASE}/api/workflow`, { method: "OPTIONS" }), env, {});
  assert.equal(preflight.status, 204);
});

// ----------------------------------------------------------- 6 / honesty gate

test("provider-disabled response is honest: no AI text, no execution claim", async () => {
  const { env } = await freshEnv();
  const session = await humanSession(env, { origin: BASE, label: "m722b-honesty" });
  const response = await workerFetch(get("/api/workflow", humanHeaders(session)), env, {});
  const body = await response.json();

  assert.equal(body.ai.available, false);
  assert.equal(body.ai.generated, false);
  assert.equal(body.execution.available, false);
  assert.match(body.ai.reason, /no_enabled_llm_provider|human_session_required/);
  assert.match(body.ai.notice, /deterministic/i);
  assert.ok(body.notice.some((item) => /deterministic/i.test(item)));
  assert.equal(body.execution.providers.every((entry) => entry.enabled === false && entry.available === false), true);

  const claimable = JSON.stringify({
    notice: body.notice, limitations: body.limitations, ai: body.ai, execution: body.execution,
    steps: body.steps.map((step) => [step.why, step.what_you_need, step.expected_result, step.next_action])
  });
  assert.equal(/\bsuccess(?:ful)?\b|\bsucceeded\b|\bcompleted\b/i.test(claimable), false);
});

// ------------------------------------------ 7 / pure builder and route safety

test("buildWorkflowJourney is deterministic, bounded and never invents a route", () => {
  const input = {
    ownerKind: "human_session",
    project: { id: "proj_0000000000000001", name: "Study", scientific_objective: "Objective", status: "active", dataset_count: 1, run_count: 1 },
    projects: Array.from({ length: 500 }, (_, index) => ({
      id: `proj_${index.toString(16).padStart(16, "0")}`, name: "P", status: "active", dataset_count: 1, run_count: 1
    })),
    datasets: Array.from({ length: 500 }, (_, index) => ({
      id: `ds_${index.toString(16).padStart(16, "0")}`, filename: "f.fastq", validation_state: "passed",
      size_bytes: 1, source: "metadata-import"
    })),
    runs: Array.from({ length: 500 }, (_, index) => ({
      id: `run_${index.toString(16).padStart(16, "0")}`, workflow_id: "16s-rrna-identification",
      state: "draft", execution_mode: "real"
    })),
    aiStatus: { available: false, reason: "no_enabled_llm_provider", detail: "feature_flag_disabled", test_double: false },
    providers: [
      { id: "galaxy", enabled: false }, { id: "smartsbio", enabled: false }, { id: "ninerouter", enabled: false }
    ],
    executionMode: "real", requestedDataset: null, requestedRun: null,
    generatedAt: "2026-11-30T00:00:00.000Z",
    notice: Array.from({ length: 100 }, (_, index) => `note ${index}`),
    limitations: Array.from({ length: 100 }, (_, index) => `limit ${index}`)
  };
  const first = buildWorkflowJourney(input);
  const second = buildWorkflowJourney(structuredClone(input));
  assert.deepEqual(first, second);

  assert.equal(first.steps.length, 8);
  assert.deepEqual(first.steps.map((step) => step.id), [...STEP_IDS]);
  assert.equal(first.projects.length, 200);
  assert.equal(first.datasets.length, 200);
  assert.equal(first.runs.length, 200);
  assert.ok(first.notice.length <= 20);
  assert.ok(first.limitations.length <= 20);
  assert.equal(first.ai.generated, false);

  const states = new Set(["complete", "ready", "needs_input", "requires_approval", "unavailable", "verify_with_studio"]);
  for (const step of first.steps) {
    assert.ok(states.has(step.state), `bad state ${step.state}`);
    assert.ok(step.uses.startsWith("/api/"), step.uses);
    assert.ok(ROUTES.some((route) => route.re.test(step.uses)), `invented uses route: ${step.uses}`);
    for (const hint of step.api_hints) {
      assert.ok(hint.startsWith("/api/"), hint);
      assert.ok(ROUTES.some((route) => route.re.test(hint)), `invented api_hint: ${hint}`);
    }
  }

  const source = readFileSync(new URL("../worker.js", import.meta.url), "utf8");
  assert.ok(source.includes('key: "workflow"'));
  assert.ok(source.includes("\\/api\\/workflow\\/?"));
});

test("an owned dataset and run beyond the 200-row window stay selectable without expanding the DTO", () => {
  const datasets = Array.from({ length: 205 }, (_, index) => ({
    id: `ds_${index.toString(16).padStart(16, "0")}`,
    filename: `sample-${index}.fastq`,
    validation_state: "passed",
    size_bytes: index + 1,
    source: "metadata-import"
  }));
  const runs = Array.from({ length: 205 }, (_, index) => ({
    id: `run_${index.toString(16).padStart(16, "0")}`,
    workflow_id: "16s-rrna-identification",
    state: "draft",
    execution_mode: "real"
  }));
  const selectedDataset = datasets.at(-1).id;
  const selectedRun = runs.at(-1).id;

  const body = buildWorkflowJourney({
    ownerKind: "human_session",
    generatedAt: "2026-12-16T00:00:00.000Z",
    project: {
      id: "proj_0000000000000001",
      name: "Windowed study",
      status: "active",
      dataset_count: datasets.length,
      run_count: runs.length
    },
    datasets,
    runs,
    requestedDataset: selectedDataset,
    requestedRun: selectedRun
  });

  assert.equal(body.datasets.length, 200);
  assert.equal(body.runs.length, 200);
  assert.ok(body.datasets.some((dataset) => dataset.id === selectedDataset),
    "the requested owned dataset remains in the bounded DTO");
  assert.ok(body.runs.some((run) => run.id === selectedRun),
    "the requested owned run remains in the bounded DTO");
  assert.equal(body.steps.find((step) => step.id === "dataset").state, "ready");
  assert.equal(body.steps.find((step) => step.id === "results").state, "ready");
  assert.equal(body.steps.find((step) => step.id === "results").uses, "/api/workspace/runs/:id");
  assert.equal(body.steps.find((step) => step.id === "recovery").state, "ready");
  assert.equal(body.steps.find((step) => step.id === "recovery").uses, "/api/workspace/runs/:id");
  assert.equal(body.results.state, "inspect_workspace_run");
  assert.equal(body.results.studio_url, null, "run_ workspace records are never sent to Studio");
  assert.equal(body.results.workspace_run_id, selectedRun);
  assert.equal(body.results.workspace_run_url, `/api/workspace/runs/${selectedRun}`);
  assert.ok(body.results.note.includes("not a Results Studio job_ result"));
  assert.equal(body.results.note.includes("public demonstration"), false);
});

test("an owned legacy job_ record keeps its Results Studio link", () => {
  const jobId = "job_1111111111111111";
  const body = buildWorkflowJourney({
    ownerKind: "human_session",
    project: { id: "proj_0000000000000001", name: "Legacy result project", status: "active" },
    runs: [{ id: jobId, workflow_id: "microbiome-analysis", state: "succeeded", execution_mode: "real" }],
    requestedRun: jobId
  });
  assert.equal(body.results.state, "verify_with_studio");
  assert.equal(body.results.workspace_run_id, null);
  assert.equal(body.results.studio_url, `microbiome-studio.html?run_id=${jobId}`);
  assert.equal(body.steps.find((step) => step.id === "results").state, "verify_with_studio");
  assert.equal(body.steps.find((step) => step.id === "results").uses, "/api/ai/workflows/microbiome/result");
});

test("a labelled test double is never promoted to real AI availability", () => {
  const body = buildWorkflowJourney({
    ownerKind: "human_session",
    generatedAt: "2026-11-30T00:00:00.000Z",
    aiStatus: { available: true, reason: null, detail: null, test_double: true }
  });
  assert.equal(body.ai.available, false);
  assert.equal(body.ai.generated, false);
  const text = JSON.stringify(body);
  for (const marker of ["test_double", "AI_GENERATED_PLACEHOLDER", "MODEL_ONLY_SENTINEL", "generated_text"]) {
    assert.equal(text.includes(marker), false, `leaked ${marker}`);
  }
});

test("an enabled provider flag still cannot make execution available", () => {
  const body = buildWorkflowJourney({
    ownerKind: "human_session",
    generatedAt: "2026-11-30T00:00:00.000Z",
    providers: [
      { id: "galaxy", enabled: true },
      { id: "smartsbio", enabled: false },
      { id: "ninerouter", enabled: false }
    ]
  });
  assert.equal(body.execution.available, false);
  assert.equal(body.execution.reason, "dependencies_not_verified");
  assert.match(body.execution.notice, /no execution is claimed/i);
  const galaxy = body.execution.providers.find((entry) => entry.id === "galaxy");
  assert.equal(galaxy.enabled, true);
  assert.equal(galaxy.available, false);
});

test("unknown dataset/run ids are not echoed; the result falls back to a labelled demo run", async () => {
  const { env } = await freshEnv();
  const session = await humanSession(env, { origin: BASE, label: "m722b-selection" });
  const foreignDataset = "ds_ffffffffffffffff";
  const foreignRun = "job_ffffffffffffffff";
  const response = await workerFetch(get(`/api/workflow?dataset=${foreignDataset}&run=${foreignRun}`, humanHeaders(session)), env, {});
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes(foreignDataset), false);
  assert.equal(text.includes(foreignRun), false);
  const body = JSON.parse(text);
  assert.equal(body.results.state, "verify_with_studio");
  assert.equal(body.results.public_demo_run_id, PUBLIC_DEMO_RUN_ID);
  assert.ok(body.results.studio_url.includes(`run_id=${PUBLIC_DEMO_RUN_ID}`));
  assert.match(body.results.note, /public demonstration/i);
});

// ------------------------------------- 8 / existing journey contracts untouched

test("existing question contract: association wording is taxa_association", async () => {
  const { env, session, projectId } = await seededHumanEnv("m722b-question-contract");
  const response = await onQuestion({
    request: postJson("/api/assistant/questions", {
      question: "Which taxa are associated with body site in this project?", project: projectId
    }, humanHeaders(session)),
    env
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.question_kind, "taxa_association");
  assert.equal(body.deterministic, true);
});

test("existing plan contract: association is blocked, identification keeps consent-gated BLAST", async () => {
  const { env, session, projectId, datasetId } = await seededHumanEnv("m722b-plan-contract");
  const planRequest = (question) => postJson("/api/assistant/plans", {
    question, project: projectId, dataset: datasetId
  }, humanHeaders(session));

  const association = await onPlan({ request: planRequest("Which taxa are associated with body site in this project?"), env });
  assert.equal(association.status, 200);
  const associationBody = await association.json();
  assert.equal(associationBody.status, "blocked");
  assert.equal(associationBody.steps.some((step) => step.tool_id === "ncbi.blastn"), false);
  assert.equal(associationBody.execution.submitted, false);

  const identification = await onPlan({ request: planRequest("Identify taxa with BLAST"), env });
  assert.equal(identification.status, 200);
  const identificationBody = await identification.json();
  const blast = identificationBody.steps.find((step) => step.tool_id === "ncbi.blastn");
  assert.ok(blast);
  assert.equal(blast.consent_required, true);
  assert.equal(blast.external_egress, true);
  assert.equal(identificationBody.execution.submitted, false);
});

// ------------------------------------------------- 9 / generated text sentinel

test("provider-disabled JSON contains no model text sentinel or test-double claim", async () => {
  const { env } = await freshEnv();
  const session = await humanSession(env, { origin: BASE, label: "m722b-sentinel" });
  const response = await workerFetch(get("/api/workflow", humanHeaders(session)), env, {});
  const text = await response.text();
  for (const sentinel of ["MODEL_ONLY_SENTINEL", "AI_GENERATED_PLACEHOLDER", "test_double", "usr_", "owner_"]) {
    assert.equal(text.includes(sentinel), false, `leaked ${sentinel}`);
  }
  const body = JSON.parse(text);
  assert.equal(body.ai.generated, false);
  assert.equal(Object.hasOwn(body, "generated"), false);
  assert.equal(Object.hasOwn(body, "app_state"), false);
});
