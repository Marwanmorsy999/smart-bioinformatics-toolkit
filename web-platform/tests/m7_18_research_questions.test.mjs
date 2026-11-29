// M7.18 question classification tests: dataset facts and research intent stay
// separate, and supplied projects are always owner-scoped. Offline only.
import test from "node:test";
import assert from "node:assert/strict";

import { onQuestion } from "../functions/api/assistant/research.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { TOKEN_A, TOKEN_B, ownerOf } from "./helpers/workspace.mjs";

const PROJECT = "proj_cccccccccccccccc";
const DATASET = "ds_cccccccccccccccc";
const RUN = "run_cccccccccccccccc";

async function seeded() {
  const owner = await ownerOf(TOKEN_A);
  const { db } = createFakeD1AI({
    projects: [{ public_id: PROJECT, name: "Body-site study", owner, settings_json: "{}",
      created_at: "2026-11-29T00:00:00.000Z", description: "Gut and skin samples",
      scientific_objective: "Assess taxa by body site", status: "active", updated_at: null }],
    datasets: [{ public_id: DATASET, project_id: PROJECT, filename: "moving-pictures.fastq.gz",
      sha256: "c".repeat(64), size_bytes: 88, mime: null, storage_ref: "label",
      fasta_text: "ACGT_SECRET", created_at: "2026-11-29T00:00:00.000Z", file_format: "fastq",
      source: "upload", validation_state: "warn", provider_history_ref: null, uploaded_at: null,
      owner, is_demo: 0 }],
    workspace_runs: [{ public_id: RUN, project_id: PROJECT, workflow_id: "16s-rrna-identification",
      workflow_version: "1.0.0", objective: "asv", input_datasets_json: JSON.stringify([DATASET]),
      params_json: "{}", execution_provider: "local", execution_mode: "real", state: "succeeded",
      created_at: "2026-11-29T00:00:00.000Z", completed_at: null, steps_json: "[]",
      artifact_refs_json: "[]", validation_json: "{}", provenance_json: "{}", error_json: "null",
      owner, is_demo: 0 }]
  });
  return { db, owner };
}

function post(payload, token = TOKEN_A, method = "POST") {
  return new Request("https://research.test/api/assistant/questions", {
    method,
    headers: { "Content-Type": "application/json", "X-Agent-Token": token },
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
}

test("dataset facts are facts and wants are intent, never facts", async () => {
  const { db } = await seeded();
  const response = await onQuestion({ request: post({
    question: "Which taxa are associated with body site in this project?",
    project: PROJECT
  }), env: mockAIEnv(db, TOKEN_A) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.deterministic, true);
  assert.equal(body.question_kind, "taxa_association");
  const evidence = JSON.stringify(body.evidence);
  assert.match(evidence, /moving-pictures\.fastq\.gz/);
  assert.match(evidence, /"field":"dataset\.validation_state","value":"warn"/);
  assert.match(evidence, /"field":"dataset\.file_format","value":"fastq"/);
  assert.match(evidence, /"run.state","value":"run_cccccccccccccccc: succeeded"/);
  assert.equal(evidence.includes("ACGT_SECRET"), false);
  const wants = JSON.stringify(body.wants);
  assert.match(wants, /[Ii]nvestigate/);
  assert.equal(wants.includes("moving-pictures.fastq.gz"), false);
  assert.equal(wants.includes("warn"), false);
  assert.ok(body.missing_information.some((item) => /outcome|abundance|stored result/i.test(item)));
  assert.ok(body.clarifying_questions.length > 0);
  assert.match(body.epistemic_note, /not model output/i);
});

test("a question without a project reports no project facts", async () => {
  const { db } = await seeded();
  const response = await onQuestion({ request: post({
    question: "How should I compare groups in a microbiome study?"
  }), env: mockAIEnv(db, TOKEN_A) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.question_kind, "group_comparison");
  assert.deepEqual(body.evidence, { from_project: [], from_dataset: [] });
  assert.ok(body.missing_information.some((item) => /owned project/i.test(item)));
  assert.ok(body.clarifying_questions.some((item) => /groups/i.test(item)));
});

test("all deterministic question kinds are reachable", async () => {
  const { db } = await seeded();
  const env = mockAIEnv(db, TOKEN_A);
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
    const response = await onQuestion({ request: post({ question }), env });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).question_kind, expected, question);
  }
});

test("a supplied project must be valid and owned", async () => {
  const { db } = await seeded();
  const env = mockAIEnv(db, TOKEN_A);
  const invalid = await onQuestion({ request: post({ question: "Why?", project: "proj_123" }), env });
  assert.equal(invalid.status, 400);
  const otherOwner = await onQuestion({ request: post({ question: "Why?", project: PROJECT }, TOKEN_B),
    env: mockAIEnv(db, TOKEN_B) });
  assert.equal(otherOwner.status, 404);
  const anonymous = await onQuestion({ request: post({ question: "Why?", project: PROJECT }, null),
    env: mockAIEnv(db, TOKEN_A) });
  assert.equal(anonymous.status, 401);
});

test("body and method validation is bounded", async () => {
  const { db } = await seeded();
  const env = mockAIEnv(db, TOKEN_A);
  const tooLong = await onQuestion({ request: post({ question: "x".repeat(2001) }), env });
  assert.equal(tooLong.status, 400);
  const wrongType = await onQuestion({ request: post({ question: 42 }), env });
  assert.equal(wrongType.status, 400);
  const noText = await onQuestion({ request: post({ question: "   " }), env });
  assert.equal(noText.status, 400);
  const badMethod = await onQuestion({ request: post(undefined, TOKEN_A, "GET"), env });
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.get("Allow"), "POST");
});
