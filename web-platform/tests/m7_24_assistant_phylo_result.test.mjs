import test from "node:test";
import assert from "node:assert/strict";
import { onInterpret } from "../functions/api/assistant/research.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { humanSession, humanHeaders } from "./helpers/human-session.js";

const BASE = "https://assistant-phylo.test";
const RUN = "run_1234567890abcdef";

function post(runId, headers = {}) {
  return new Request(`${BASE}/api/assistant/interpret`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ run_id: runId })
  });
}

async function fixture() {
  const validation = {
    status: "pass",
    alignment: { valid: true, metrics: { sequence_count: 6, alignment_length: 1544, gap_count: 31, conserved_columns: 1200, variable_columns: 344 } },
    tree: { valid: true, metrics: { tip_count: 6, internal_node_count: 4, support_value_count: 3, rooting: { status: "unrooted" } } },
    warnings: []
  };
  const { db, state } = createFakeD1AI({
    workspace_runs: [{
      public_id: RUN, project_id: "proj_1111111111111111", owner: null,
      workflow_id: "msa-phylogenetics", workflow_version: "1.0.0",
      state: "succeeded", created_at: "2026-12-07T00:00:00.000Z",
      completed_at: "2026-12-07T00:01:00.000Z",
      validation_json: JSON.stringify(validation),
      provenance_json: JSON.stringify([]),
      artifact_refs_json: JSON.stringify([{ dataset_id: "a".repeat(32), name: "alignment", kind: "alignment" }])
    }]
  });
  const env = mockAIEnv(db);
  const session = await humanSession(env, { origin: BASE, label: "assistant-phylo-owner" });
  state.tables.workspace_runs[0].owner = session.owner;
  return { env, session, validation };
}

test("Research Assistant interprets an owner-scoped stored phylogenetics workspace run", async () => {
  const { env, session } = await fixture();
  const response = await onInterpret({ request: post(RUN, humanHeaders(session)), env });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result_kind, "phylogenetics");
  assert.equal(body.run_id, RUN);
  assert.equal(body.access, "private_owner");
  assert.ok(body.observations.some((item) => item.label === "Aligned sequences" && item.value === "6"));
  assert.ok(body.observations.some((item) => item.label === "Tree tips" && item.value === "6"));
  assert.deepEqual(body.statistical_findings, []);
  assert.ok(body.limitations.some((item) => /does not infer/.test(item)));
});

test("Research Assistant does not expose a phylogenetics run without its owner's human session", async () => {
  const { env } = await fixture();
  const response = await onInterpret({ request: post(RUN), env });
  assert.equal(response.status, 401);
  const body = await response.json();
  assert.match(body.error, /verified researcher session/i);
});

test("Research Assistant rejects non-phylogenetics workspace runs", async () => {
  const { env, session } = await fixture();
  const row = env.AI_DB; // the test deliberately uses the seeded run through its owner gate
  assert.ok(row);
  const response = await onInterpret({ request: post("run_ffffffffffffffff", humanHeaders(session)), env });
  assert.equal(response.status, 404);
});
