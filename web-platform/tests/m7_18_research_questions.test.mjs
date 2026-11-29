// M7.18.1 question brief tests. A verified HUMAN session is required for every
// brief, projectless or not. Project facts are loaded with the verified owner
// only; projectless briefs are deterministic and contain no project data.
// Offline only: in-process Better Auth sessions and metadata-driven fake D1.
import test from "node:test";
import assert from "node:assert/strict";

import { onQuestion } from "../functions/api/assistant/research.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { TOKEN_A } from "./helpers/workspace.mjs";
import { humanSession, humanHeaders } from "./helpers/human-session.js";

const PROJECT = "proj_cccccccccccccccc";
const DATASET = "ds_cccccccccccccccc";
const RUN = "run_cccccccccccccccc";
const BASE = "https://m7181-questions.test";
const SECRET = "ACGT_SECRET_PROJECT_TEXT";

async function seeded(owner, label = "m7181-questions-owner") {
  const { db, state } = createFakeD1AI({ projects: [], datasets: [], workspace_runs: [] });
  const env = mockAIEnv(db, TOKEN_A);
  const session = await humanSession(env, { origin: BASE, label });
  state.tables.projects.push({
    public_id: PROJECT, name: "Body-site study", owner: session.owner, settings_json: "{}",
    created_at: "2026-11-29T00:00:00.000Z", description: "Gut and skin samples",
    scientific_objective: "Assess taxa by body site", status: "active", updated_at: null
  });
  state.tables.datasets.push({
    public_id: DATASET, project_id: PROJECT, filename: "moving-pictures.fastq.gz",
    sha256: "c".repeat(64), size_bytes: 88, mime: null, storage_ref: "label",
    fasta_text: SECRET, created_at: "2026-11-29T00:00:00.000Z", file_format: "fastq",
    source: "upload", validation_state: "warn", provider_history_ref: null,
    uploaded_at: null, owner: session.owner, is_demo: 0
  });
  state.tables.workspace_runs.push({
    public_id: RUN, project_id: PROJECT, workflow_id: "16s-rrna-identification",
    workflow_version: "1.0.0", objective: "asv", input_datasets_json: JSON.stringify([DATASET]),
    params_json: "{}", execution_provider: "local", execution_mode: "real", state: "succeeded",
    created_at: "2026-11-29T00:00:00.000Z", completed_at: null, steps_json: "[]",
    artifact_refs_json: "[]", validation_json: "{}", provenance_json: "{}", error_json: "null",
    owner: session.owner, is_demo: 0
  });
  return { env, session, state, owner };
}

function post(payload, headers = {}, method = "POST") {
  return new Request(`${BASE}/api/assistant/questions`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
}

test("dataset facts are facts and wants are intent, never facts", async () => {
  const { env, session } = await seeded();
  const response = await onQuestion({ request: post({
    question: "Which taxa are associated with body site in this project?", project: PROJECT
  }, humanHeaders(session)), env });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.deterministic, true);
  assert.equal(body.question_kind, "taxa_association");
  const evidence = JSON.stringify(body.evidence);
  assert.match(evidence, /moving-pictures\.fastq\.gz/);
  assert.match(evidence, /"field":"dataset\.validation_state","value":"warn"/);
  assert.match(evidence, /"field":"dataset\.file_format","value":"fastq"/);
  assert.match(evidence, /"run.state","value":"run_cccccccccccccccc: succeeded"/);
  assert.equal(evidence.includes(SECRET), false);
  const wants = JSON.stringify(body.wants);
  assert.match(wants, /[Ii]nvestigate/);
  assert.equal(wants.includes("moving-pictures.fastq.gz"), false);
  assert.equal(wants.includes("warn"), false);
  assert.ok(body.missing_information.some((item) => /outcome|abundance|stored result/i.test(item)));
  assert.ok(body.clarifying_questions.length > 0);
  assert.match(body.epistemic_note, /not model output/i);
  assert.match(body.notice, /projectless briefs are deterministic and contain no project data/i);
});

test("a projectless brief is 200 with a verified session but carries no project data", async () => {
  const { env, session } = await seeded();
  const response = await onQuestion({ request: post({
    question: "How should I compare groups in a microbiome study?"
  }, humanHeaders(session)), env });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.question_kind, "group_comparison");
  assert.deepEqual(body.evidence, { from_project: [], from_dataset: [] });
  const text = JSON.stringify(body);
  for (const marker of [PROJECT, DATASET, RUN, SECRET, "Body-site study", "Gut and skin samples"]) {
    assert.equal(text.includes(marker), false, `projectless brief leaked ${marker}`);
  }
  assert.match(body.notice, /verified human session is required/i);
  assert.match(body.epistemic_note, /Generic projectless briefs are deterministic and contain no project data/i);
  assert.ok(body.missing_information.some((item) => /owned project/i.test(item)));
  assert.ok(body.clarifying_questions.some((item) => /groups/i.test(item)));
});

test("anonymous projectless and project briefs are both 401", async () => {
  const { env } = await seeded();
  const projectless = await onQuestion({ request: post({
    question: "How should I compare groups in a microbiome study?"
  }), env });
  assert.equal(projectless.status, 401);
  const withProject = await onQuestion({ request: post({
    question: "Why?", project: PROJECT
  }), env });
  assert.equal(withProject.status, 401);
  for (const response of [projectless, withProject]) {
    const text = await response.text();
    assert.equal(text.includes(SECRET), false);
    assert.equal(text.includes(PROJECT), false);
  }
});

test("an operator token is not a verified human session", async () => {
  const { env } = await seeded();
  const response = await onQuestion({ request: post({ question: "Why?", project: PROJECT },
    { "X-Agent-Token": TOKEN_A }), env });
  assert.equal(response.status, 401);
  assert.equal((await response.text()).includes(SECRET), false);
});

test("all deterministic question kinds are reachable with a human session", async () => {
  const { env, session } = await seeded();
  const cases = [
    ["Compare treatment and control groups", "group_comparison"],
    ["Which taxa are associated with this variable?", "taxa_association"],
    ["Compare these two 16S sequences for similarity", "sequence_comparison"],
    ["Which protein domain is present here?", "protein_region"],
    ["Is this dataset suitable for FASTQ analysis?", "dataset_suitability"],
    ["Explain this stored result", "result_interpretation"],
    ["Tell me something vague", "general_method"]
  ];
  for (const [question, expected] of cases) {
    const response = await onQuestion({ request: post({ question }, humanHeaders(session)), env });
    assert.equal(response.status, 200, question);
    assert.equal((await response.json()).question_kind, expected, question);
  }
});

test("M7.18.2: taxa group-comparison wording classifies as taxa_association", async () => {
  const { env, session } = await seeded();
  const questions = [
    "Which taxa differ between groups?",
    "Which taxa differ between case and control groups?",
    "Compare microbial abundance between groups.",
    "Are there differences in microbial composition between sample groups?"
  ];
  for (const question of questions) {
    const response = await onQuestion({ request: post({ question }, humanHeaders(session)), env });
    assert.equal(response.status, 200, question);
    assert.equal((await response.json()).question_kind, "taxa_association", question);
  }
});

test("a supplied project must be valid and owned by the verified human", async () => {
  const { env, session } = await seeded();
  const invalid = await onQuestion({ request: post({ question: "Why?", project: "proj_123" },
    humanHeaders(session)), env });
  assert.equal(invalid.status, 400);

  // A separate env/database scopes a different in-process researcher.
  const { db: otherDb } = createFakeD1AI({ projects: [], datasets: [], workspace_runs: [] });
  const otherEnv = mockAIEnv(otherDb, TOKEN_A);
  const other = await humanSession(otherEnv, { origin: BASE, label: "m7181-questions-other" });
  const otherOwner = await onQuestion({ request: post({ question: "Why?", project: PROJECT },
    humanHeaders(other)), env: otherEnv });
  assert.equal(otherOwner.status, 404);
  assert.equal((await otherOwner.text()).includes(SECRET), false);
  assert.notEqual(other.owner, session.owner);
});

test("expired/invalid and unconfigured sessions fail closed", async () => {
  const { env } = await seeded();
  const invalid = await onQuestion({ request: post({ question: "Why?" },
    { cookie: "better-auth.session_token=invalid" }), env });
  assert.equal(invalid.status, 401);
  const unconfigured = await onQuestion({ request: post({ question: "Why?" },
    { cookie: "better-auth.session_token=x" }), env: { AI_DB: env.AI_DB } });
  assert.equal(unconfigured.status, 503);
});

test("body and method validation is bounded", async () => {
  const { env, session } = await seeded();
  const headers = humanHeaders(session);
  const tooLong = await onQuestion({ request: post({ question: "x".repeat(2001) }, headers), env });
  assert.equal(tooLong.status, 400);
  const wrongType = await onQuestion({ request: post({ question: 42 }, headers), env });
  assert.equal(wrongType.status, 400);
  const noText = await onQuestion({ request: post({ question: "   " }, headers), env });
  assert.equal(noText.status, 400);
  const badMethod = await onQuestion({ request: post(undefined, headers, "GET"), env });
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.get("Allow"), "POST");
});
