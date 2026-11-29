// M7.18 plan proposal tests. The planner is a proposal builder only: no job,
// approval, consent or provider call may be produced by these requests.
import test from "node:test";
import assert from "node:assert/strict";

import { classifyQuestion, hasAssociationIntent, onPlan } from "../functions/api/assistant/research.js";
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

test("taxa_association is blocked: no BLAST/taxonomy steps or alternatives", async () => {
  const { db, state } = await seeded();
  const question = "Which taxa are associated with body site in this project?";
  assert.equal(classifyQuestion(question), "taxa_association");
  const response = await onPlan({ request: post({
    question, project: PROJECT, dataset: DATASET
  }), env: mockAIEnv(db, TOKEN_A) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "blocked");
  assert.equal(body.plan_status, "incomplete");
  assert.deepEqual(body.steps, []);
  assert.equal(body.execution.submitted, false);

  const text = JSON.stringify(body);
  for (const forbidden of ["ncbi.blastn", "microbiome-16s.taxonomy", "BLASTN", "taxonomy verdict"]) {
    assert.equal(text.includes(forbidden), false, `association plan offered identification: ${forbidden}`);
  }
  for (const needed of ["per-feature abundance table", "sample metadata", "group/explanatory variable"]) {
    assert.ok(body.required_inputs.some((item) => item.includes(needed)), `missing required input ${needed}`);
  }
  assert.ok(body.method_alternatives.some((item) => /compositional-aware differential abundance|correlation/i.test(item.method)));
  assert.ok(body.method_alternatives.some((item) => item.catalog_check?.matching_tool_ids?.length === 0));
  assert.ok(body.expected_outputs.length > 0);
  assert.ok(body.limitations.some((item) => /no analysis was run and no finding exists/i.test(item)));
  assert.ok(body.clarifying_questions.some((item) => /per-feature abundance table/i.test(item)));
  assert.ok(body.clarifying_questions.some((item) => /explanatory variable/i.test(item)));
  assert.ok(state.calls.every((call) => call.kind === "all"), "planning performed a write");
});

test("association wording hard-overrides group-comparison token scoring", async () => {
  const { db } = await seeded();
  const phrasings = [
    "Which taxa are associated with the treatment group?",
    "Is there a correlation between taxa abundance and treatment?"
  ];
  for (const question of phrasings) {
    assert.equal(classifyQuestion(question), "taxa_association", question);
    const response = await onPlan({ request: post({
      question, project: PROJECT, dataset: DATASET
    }), env: mockAIEnv(db, TOKEN_A) });
    assert.equal(response.status, 200, question);
    const body = await response.json();
    assert.equal(body.status, "blocked", question);
    assert.equal(body.plan_status, "incomplete", question);
    assert.deepEqual(body.steps, [], question);
    assert.equal(body.steps.some((step) => step.tool_id === "ncbi.blastn"), false, question);
    assert.equal(body.steps.some((step) => step.tool_id === "microbiome-16s.taxonomy"), false, question);
    const text = JSON.stringify(body.method_alternatives);
    for (const forbidden of ["ncbi.blastn", "microbiome-16s.taxonomy", "BLASTN", "taxonomy verdict"]) {
      assert.equal(text.includes(forbidden), false, `${question}: identification alternative ${forbidden}`);
    }
    assert.ok(body.clarifying_questions.some((item) => /abundance table/i.test(item)), question);
  }
});

test("the catalog really has no association/statistical-test tool", () => {
  const pattern = /\b(association|differential abundance|correlation|statistical test|hypothesis test)\b/i;
  const matches = listCatalog()
    .filter((entry) => pattern.test(`${entry.id} ${entry.scientific_purpose ?? ""} ${entry.description ?? ""}`))
    .map((entry) => entry.id);
  assert.deepEqual(matches, []);
});

test("a genuine identification question keeps the BLASTN alternative", async () => {
  const { db } = await seeded();
  for (const question of ["Identify taxa with BLAST", "Identify this sequence with BLAST"]) {
    assert.notEqual(classifyQuestion(question), "taxa_association", question);
    const response = await onPlan({ request: post({
      question, project: PROJECT, dataset: DATASET
    }), env: mockAIEnv(db, TOKEN_A) });
    assert.equal(response.status, 200, question);
    const body = await response.json();
    assert.notEqual(body.status, "blocked", question);
    assert.ok(body.steps.some((step) => step.tool_id === "ncbi.blastn"), question);
    assert.ok(body.method_alternatives.some((item) => /NCBI BLASTN/i.test(item.method)), question);
  }
});

// ------------------------------------------ M7.18.2 association intent (regression)

const ASSOCIATION_PHRASES = [
  "Which taxa differ between groups?",
  "Which taxa differ between case and control groups?",
  "What bacterial taxa are associated with treatment?",
  "Compare microbial abundance between groups.",
  "Which taxa are enriched in one group?",
  "Are there differences in microbial composition between sample groups?"
];

test("M7.18.2: taxa group comparisons are association questions, never BLASTN", async () => {
  for (const question of ASSOCIATION_PHRASES) {
    assert.equal(hasAssociationIntent(question), true, question);
    assert.equal(classifyQuestion(question), "taxa_association", question);
    const { db, state } = await seeded();
    const response = await onPlan({ request: post({
      question, project: PROJECT, dataset: DATASET
    }), env: mockAIEnv(db, TOKEN_A) });
    assert.equal(response.status, 200, question);
    const body = await response.json();
    assert.equal(body.status, "blocked", question);
    assert.equal(body.plan_status, "incomplete", question);
    assert.deepEqual(body.steps, [], question);
    assert.equal(body.execution.submitted, false, question);

    const text = JSON.stringify(body);
    for (const forbidden of ["ncbi.blastn", "microbiome-16s.taxonomy", "BLASTN", "taxonomy verdict"]) {
      assert.equal(text.includes(forbidden), false, `${question}: identification leaked (${forbidden})`);
    }
    for (const needed of ["per-feature abundance table", "sample metadata", "group/explanatory variable"]) {
      assert.ok(body.required_inputs.some((item) => item.includes(needed)), `${question}: missing ${needed}`);
    }

    const proposal = body.method_alternatives.find((item) => item.catalog_check);
    assert.ok(proposal, `${question}: no catalog-checked association proposal`);
    assert.equal(proposal.catalog_check.checked_entries, listCatalog().length, question);
    assert.deepEqual(proposal.catalog_check.matching_tool_ids, [], question);
    assert.ok(body.evidence_basis.catalog_version, question);
    assert.ok(body.expected_outputs.length > 0, question);
    assert.ok(body.limitations.some((item) => /no analysis was run and no finding exists/i.test(item)), question);
    assert.ok(body.clarifying_questions.some((item) => /abundance table/i.test(item)), question);
    assert.ok(body.clarifying_questions.some((item) => /explanatory variable|group or explanatory/i.test(item)), question);
    assert.ok(state.calls.length > 0, question);
    assert.ok(state.calls.every((call) => call.kind === "all"), `${question}: planning performed a write`);
  }
});

test("M7.18.2: genuine sequence identification still proposes BLASTN", async () => {
  const identification = [
    "Identify taxa with BLAST",
    "Identify this sequence with BLAST",
    "Identify this sequence",
    "Which organism matches this nucleotide sequence?"
  ];
  const catalog = new Set(catalogIds());
  for (const [index, question] of identification.entries()) {
    assert.equal(hasAssociationIntent(question), false, question);
    assert.notEqual(classifyQuestion(question), "taxa_association", question);
    const { db, state } = await seeded();
    const response = await onPlan({ request: post({
      question, project: PROJECT, dataset: DATASET
    }), env: mockAIEnv(db, TOKEN_A) });
    assert.equal(response.status, 200, question);
    const body = await response.json();
    assert.notEqual(body.status, "blocked", question);
    assert.equal(body.execution.submitted, false, question);
    assert.equal(body.execution.consent_required, true, question);
    assert.ok(body.steps.some((step) => step.tool_id === "ncbi.blastn"
      && step.external_egress === true && step.consent_required === true), question);
    for (const step of body.steps) assert.ok(catalog.has(step.tool_id), `${question}: unknown tool ${step.tool_id}`);
    if (index < 2) {
      assert.ok(body.method_alternatives.some((item) => /NCBI BLASTN/i.test(item.method)), question);
    }
    assert.ok(state.calls.every((call) => call.kind === "all"), question);
  }
});

test("M7.18.2: identification wins when BLAST wording carries no comparison intent", async () => {
  const question = "Compare my 16S sequence with NCBI BLAST";
  assert.equal(hasAssociationIntent(question), false, question);
  assert.notEqual(classifyQuestion(question), "taxa_association", question);
  const { db } = await seeded();
  const response = await onPlan({ request: post({
    question, project: PROJECT, dataset: DATASET
  }), env: mockAIEnv(db, TOKEN_A) });
  assert.equal(response.status, 200, question);
  const body = await response.json();
  assert.notEqual(body.status, "blocked", question);
  assert.ok(body.steps.some((step) => step.tool_id === "ncbi.blastn"), question);
  assert.ok(body.method_alternatives.some((item) => /NCBI BLASTN/i.test(item.method)), question);
});

test("M7.18.2: missing group metadata stays honest when no dataset is selected", async () => {
  const { db, state } = await seeded();
  const response = await onPlan({ request: post({
    question: "Which taxa differ between groups?", project: PROJECT
  }), env: mockAIEnv(db, TOKEN_A) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "blocked");
  assert.equal(body.plan_status, "incomplete");
  assert.deepEqual(body.steps, []);
  assert.ok(body.clarifying_questions.some((item) => /Select a dataset/i.test(item)));
  assert.ok(body.clarifying_questions.some((item) => /group or explanatory variable/i.test(item)));
  assert.ok(body.required_inputs.some((item) => /group\/explanatory variable definition/i.test(item)));
  assert.ok(body.required_inputs.some((item) => /not selected/i.test(item)));
  // No group label is invented from project DTOs (e.g. the dataset storage_ref "label").
  assert.equal(Object.hasOwn(body, "group_labels"), false);
  assert.equal(body.clarifying_questions.some((item) => /\blabel\b/i.test(item)), false);
  assert.ok(state.calls.every((call) => call.kind === "all"));
});

test("M7.18.2: planning never makes an external request even if fetch throws", async () => {
  const { db } = await seeded();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("unexpected external request"); };
  try {
    for (const question of ["Which taxa differ between groups?", "Identify taxa with BLAST"]) {
      const response = await onPlan({ request: post({
        question, project: PROJECT, dataset: DATASET
      }), env: mockAIEnv(db, TOKEN_A) });
      assert.equal(response.status, 200, question);
      const body = await response.json();
      assert.equal(body.execution.submitted, false, question);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
