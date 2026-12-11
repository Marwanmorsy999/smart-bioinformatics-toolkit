import test from "node:test";
import assert from "node:assert/strict";
import {
  createWorkbenchAiHandoff, consumeWorkbenchAiHandoff,
  WORKBENCH_AI_HANDOFF_KEY, WORKBENCH_AI_HANDOFF_TTL_MS
} from "../public/js/workbench-ai-handoff.js";

const PROJECT = "proj_0123456789abcdef";
const DATASET = "ds_0123456789abcdef";
function modelResponse() {
  return {
    available: true,
    generated: {
      by: "model", test_double: false, provider: "ninerouter", model: "gemini-test",
      generated_at: "2026-12-12T10:00:00.000Z", evidence_status: "unverified",
      explanation: "A bounded model suggestion.",
      proposed_steps: [{
        tool_id: "example.tool", rationale: "Model rationale.", data_required: "A registered FASTA",
        params: { threads: 2, nested: { untrusted: true } }, expected_outputs: ["alignment"],
        missing_prerequisites: ["local database"], limitations: ["screening only"]
      }],
      tool_recommendations: [{ tool_id: "example.tool", why: "A bounded reason." }],
      required_inputs: ["FASTA"], expected_outputs: ["report"], limitations: ["Research use only"]
    },
    app_state: {
      validation: { valid: true }, execution: { submitted: false }, catalog_version: "catalog-test",
      plan: { status: "proposed", objective: "Test objective", steps: [{
        tool_id: "example.tool", status: "proposed", catalog_availability: "available",
        available: true, external_egress: false, consent_required: false, params: { threads: 2 }
      }] }
    }
  };
}
function memoryStorage() {
  const values = new Map();
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); }
  };
}

test("handoff copies bounded advisory fields only, never sequence or approval", () => {
  const handoff = createWorkbenchAiHandoff({
    projectId: PROJECT, datasetId: DATASET,
    dataset: { filename: "panel.fasta", sizeBytes: 137, fileFormat: "fasta" },
    question: "Recommend the next analysis.", body: modelResponse(), createdAt: 1000
  });
  assert.ok(handoff);
  assert.equal(handoff.projectId, PROJECT);
  assert.equal(handoff.datasetId, DATASET);
  assert.equal(handoff.dataset.filename, "panel.fasta");
  assert.equal(handoff.recommendation.proposedSteps[0].toolId, "example.tool");
  assert.deepEqual(handoff.recommendation.proposedSteps[0].params, { threads: 2 },
    "scalar parameters are retained while nested model values are excluded");
  assert.equal(JSON.stringify(handoff).includes("ACGT"), false);
  assert.equal(Object.hasOwn(handoff, "approved"), false);
  assert.equal(Object.hasOwn(handoff, "sequence"), false);
});

test("fallback, test-double and invalid model responses cannot create a handoff", () => {
  const base = modelResponse();
  assert.equal(createWorkbenchAiHandoff({ projectId: PROJECT, question: "Question", body: { ...base, generated: false } }), null);
  base.generated.test_double = true;
  assert.equal(createWorkbenchAiHandoff({ projectId: PROJECT, question: "Question", body: base }), null);
  base.generated.test_double = false;
  base.app_state.validation.valid = false;
  assert.equal(createWorkbenchAiHandoff({ projectId: PROJECT, question: "Question", body: base }), null);
});

test("handoff is consumed once only on its matching project and dataset URL", () => {
  const storage = memoryStorage();
  const now = 100000;
  const handoff = createWorkbenchAiHandoff({ projectId: PROJECT, datasetId: DATASET, question: "Question", body: modelResponse(), createdAt: now });
  storage.setItem(WORKBENCH_AI_HANDOFF_KEY, JSON.stringify(handoff));
  const consumed = consumeWorkbenchAiHandoff({ storage, search: "?project=" + PROJECT + "&dataset=" + DATASET, now: now + 1 });
  assert.equal(consumed.question, "Question");
  assert.equal(consumed.projectId, PROJECT);
  assert.equal(storage.getItem(WORKBENCH_AI_HANDOFF_KEY), null);
  assert.equal(consumeWorkbenchAiHandoff({ storage, search: "?project=" + PROJECT + "&dataset=" + DATASET, now: now + 1 }), null);
});

test("mismatched and expired handoffs are discarded", () => {
  const now = 100000;
  const handoff = createWorkbenchAiHandoff({ projectId: PROJECT, datasetId: DATASET, question: "Question", body: modelResponse(), createdAt: now });
  const storage = memoryStorage();
  storage.setItem(WORKBENCH_AI_HANDOFF_KEY, JSON.stringify(handoff));
  assert.equal(consumeWorkbenchAiHandoff({ storage, search: "?project=" + PROJECT + "&dataset=ds_fedcba9876543210", now: now + 1 }), null);
  storage.setItem(WORKBENCH_AI_HANDOFF_KEY, JSON.stringify(handoff));
  assert.equal(consumeWorkbenchAiHandoff({ storage, search: "?project=" + PROJECT + "&dataset=" + DATASET, now: now + WORKBENCH_AI_HANDOFF_TTL_MS + 1 }), null);
});

test("invalid ids and empty questions cannot create a handoff", () => {
  const body = modelResponse();
  assert.equal(createWorkbenchAiHandoff({ projectId: "proj_other", datasetId: DATASET, question: "Question", body }), null);
  assert.equal(createWorkbenchAiHandoff({ projectId: PROJECT, datasetId: "ds_bad", question: "Question", body }), null);
  assert.equal(createWorkbenchAiHandoff({ projectId: PROJECT, datasetId: DATASET, question: " ", body }), null);
});
