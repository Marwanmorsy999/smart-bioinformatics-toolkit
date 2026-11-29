// M7.18 plan proposal tests. The planner is a proposal builder only: no job,
// approval, consent or provider call may be produced by these requests.
import test from "node:test";
import assert from "node:assert/strict";

import { onPlan } from "../functions/api/assistant/research.js";
import { catalogIds, listCatalog } from "../providers/tools/registry.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { TOKEN_A, TOKEN_B, ownerOf } from "./helpers/workspace.mjs";

const PROJECT = "proj_dddddddddddddddd";
const DATASET = "ds_dddddddddddddddd";
const OTHER_DATASET = "ds_eeeeeeeeeeeeeeee";
const RUN = "run_dddddddddddddddd";

async function seeded() {
  const owner = await ownerOf(TOKEN_A);
  const { db, state } = createFakeD1AI({
    projects: [{ public_id: PROJECT, name: "Plan study", owner, settings_json: "{}",
      created_at: "2026-11-29T00:00:00.000Z", description: "Study", scientific_objective: "Objective",
      status: "active", updated_at: null }],
    datasets: [{ public_id: DATASET, project_id: PROJECT, filename: "profile.fasta", sha256: "d".repeat(64),
      size_bytes: 40, mime: null, storage_ref: "label", fasta_text: "ACGT",
      created_at: "2026-11-29T00:00:00.000Z", file_format: "fasta", source: "upload",
      validation_state: "passed", provider_history_ref: null, uploaded_at: null, owner, is_demo: 0 }],
    workspace_runs: [{ public_id: RUN, project_id: PROJECT, workflow_id: "16s-rrna-identification",
      workflow_version: "1.0.0", objective: "asv", input_datasets_json: JSON.stringify([DATASET]),
      params_json: "{}", execution_provider: "local", execution_mode: "real", state: "succeeded",
      created_at: "2026-11-29T00:00:00.000Z", completed_at: null, steps_json: "[]",
      artifact_refs_json: "[]", validation_json: "{}", provenance_json: "{}", error_json: "null",
      owner, is_demo: 0 }]
  });
  return { db, state };
}

function post(payload, token = TOKEN_A, method = "POST") {
  return new Request("https://research.test/api/assistant/plans", {
    method,
    headers: { "Content-Type": "application/json", "X-Agent-Token": token },
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
}

const REQUIRED_FIELDS = ["deterministic", "execution", "objective", "required_inputs", "preconditions",
  "steps", "method_alternatives", "scientific_assumptions", "limitations", "clarifying_questions",
  "evidence_basis", "generated_at"];

test("plan structure is complete and all tool ids come from the real catalog", async () => {
  const { db, state } = await seeded();
  const response = await onPlan({ request: post({
    question: "Profile my FASTA with local statistics", project: PROJECT, dataset: DATASET
  }), env: mockAIEnv(db, TOKEN_A) });
  assert.equal(response.status, 200);
  const body = await response.json();
  for (const field of REQUIRED_FIELDS) assert.ok(Object.hasOwn(body, field), field);
  assert.equal(body.deterministic, true);
  assert.deepEqual(body.execution, {
    submitted: false,
    requires_approval: true,
    consent_required: false,
    approval_through: "existing plan approval UI",
    note: body.execution.note
  });
  assert.ok(body.steps.length > 0);
  const ids = new Set(catalogIds());
  const catalogById = new Map(listCatalog().map((entry) => [entry.id, entry]));
  for (const step of body.steps) {
    assert.ok(ids.has(step.tool_id), `unknown tool ${step.tool_id}`);
    const entry = catalogById.get(step.tool_id);
    assert.equal(step.availability, entry.availability);
    assert.deepEqual(step.expected_outputs, entry.output_schema.required ?? []);
    assert.deepEqual(step.dependencies, entry.dependencies);
    assert.equal(step.external_egress, entry.external_destinations.length > 0);
    assert.equal(step.consent_required, step.external_egress);
    assert.equal(step.available, typeof entry.available === "boolean" ? entry.available : step.available);
    assert.match(step.why, /Declared availability:/);
    assert.deepEqual(step.inputs, [`dataset:${DATASET}`]);
  }
  assert.deepEqual(body.evidence_basis, {
    project_id: PROJECT, dataset_id: DATASET, catalog_version: body.evidence_basis.catalog_version
  });
  assert.ok(body.evidence_basis.catalog_version);
  assert.ok(body.method_alternatives.length > 0);
  for (const alternative of body.method_alternatives) {
    for (const field of ["method", "difference", "when_to_use"]) {
      assert.equal(typeof alternative[field], "string");
      assert.ok(alternative[field].length > 0);
    }
  }
  assert.match(JSON.stringify(body.method_alternatives), /Bray/);
  assert.match(JSON.stringify(body.limitations), /nothing was submitted/i);
  // No insert/update/claim statement may be issued: only owner-scoped selects.
  assert.ok(state.calls.length > 0);
  assert.ok(state.calls.every((call) => call.kind === "all"), "planning performed a write");
});

test("consent-gated external egress is marked, never granted or submitted", async () => {
  const { db, state } = await seeded();
  const response = await onPlan({ request: post({
    question: "Identify taxa with BLAST", project: PROJECT, dataset: DATASET
  }), env: mockAIEnv(db, TOKEN_A) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.execution.submitted, false);
  assert.equal(body.execution.consent_required, true);
  assert.ok(body.steps.some((step) => step.tool_id === "ncbi.blastn" && step.external_egress && step.consent_required));
  assert.match(JSON.stringify(body.method_alternatives), /NCBI BLASTN/i);
  assert.match(JSON.stringify(body.method_alternatives), /not available|local-only|Catalog availability/i);
  assert.ok(state.calls.every((call) => call.kind === "all"));
});

test("insufficient input produces clarifying questions and unbound steps", async () => {
  const { db } = await seeded();
  const response = await onPlan({ request: post({
    question: "Profile my FASTA with local statistics", project: PROJECT
  }), env: mockAIEnv(db, TOKEN_A) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.clarifying_questions.some((item) => /Select a dataset/i.test(item)));
  assert.equal(body.evidence_basis.dataset_id, null);
  for (const step of body.steps) {
    assert.equal(step.available, false);
    assert.deepEqual(step.inputs, []);
  }
  assert.ok(body.required_inputs.some((item) => /not selected/i.test(item)));
});

test("foreign or invalid ids fail closed", async () => {
  const { db } = await seeded();
  const env = mockAIEnv(db, TOKEN_A);
  const foreignDataset = await onPlan({ request: post({
    question: "Profile my FASTA", project: PROJECT, dataset: OTHER_DATASET
  }), env });
  assert.equal(foreignDataset.status, 200);
  const foreignBody = await foreignDataset.json();
  assert.equal(foreignBody.evidence_basis.dataset_id, null);
  assert.ok(foreignBody.clarifying_questions.some((item) => /not registered in this project/i.test(item)));

  const badProject = await onPlan({ request: post({ question: "Profile FASTA", project: "proj_bad" }), env });
  assert.equal(badProject.status, 400);
  const badDataset = await onPlan({ request: post({
    question: "Profile FASTA", project: PROJECT, dataset: "ds_bad"
  }), env });
  assert.equal(badDataset.status, 400);
  const badRun = await onPlan({ request: post({
    question: "Profile FASTA", project: PROJECT, result_run: "job_bad"
  }), env });
  assert.equal(badRun.status, 400);
  const crossOwner = await onPlan({ request: post({
    question: "Profile FASTA", project: PROJECT, dataset: DATASET
  }, TOKEN_B), env: mockAIEnv(db, TOKEN_B) });
  assert.equal(crossOwner.status, 404);
  const wrongMethod = await onPlan({ request: post(undefined, TOKEN_A, "GET"), env });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "POST");
});
