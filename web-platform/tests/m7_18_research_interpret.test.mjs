// M7.18 stored-result interpretation tests. The result is seeded into the fake
// D1 exactly as an existing stored row; the handler under test reads it through
// the genuine handleResult path. No fixture is presented as a live result.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { onInterpret } from "../functions/api/assistant/research.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT = JSON.parse(readFileSync(resolve(HERE, "..", "public", "preview", "m715-result-snapshot.json"), "utf8"));
const RUN = "job_a8817e35d7534d98";
const MISSING = "job_ffffffffffffffff";

function seeded() {
  const { db, state } = createFakeD1AI({
    microbiome_runs: [{
      public_id: RUN, input_sha256: SNAPSHOT.input_sha256, metadata_sha256: SNAPSHOT.metadata_sha256,
      state: SNAPSHOT.status, plan_id: SNAPSHOT.plan_id, run_id: RUN, state_json: "{}",
      result_json: JSON.stringify(SNAPSHOT), created_at: "2026-11-29T00:00:00.000Z", completed_at: null
    }]
  });
  return { db, state };
}

function post(payload, method = "POST") {
  return new Request("https://research.test/api/assistant/interpret", {
    method,
    headers: { "Content-Type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
}

function evidenceValue(body, field) {
  return body.evidence.find((item) => item.field === field)?.value;
}

test("genuine Moving Pictures values appear exactly, with no invented ones", async () => {
  const { db, state } = await seeded();
  const response = await onInterpret({ request: post({ run_id: RUN }), env: mockAIEnv(db) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.deterministic, true);
  assert.equal(body.run_id, RUN);
  assert.equal(body.status, "succeeded");
  assert.equal(evidenceValue(body, "asv.sample_count"), SNAPSHOT.asv.sample_count);
  assert.equal(evidenceValue(body, "asv.feature_count"), SNAPSHOT.asv.feature_count);
  assert.equal(evidenceValue(body, "asv.total_assignable_reads"), SNAPSHOT.asv.total_assignable_reads);
  assert.equal(evidenceValue(body, "asv.rep_seq_count"), SNAPSHOT.asv.rep_seq_count);
  assert.equal(evidenceValue(body, "alpha.samples[0].shannon"), SNAPSHOT.alpha.samples[0].shannon);
  assert.equal(evidenceValue(body, "alpha.samples[0].observed_features"), SNAPSHOT.alpha.samples[0].observed_features);
  assert.equal(evidenceValue(body, "pcoa.variance_explained.PC1"), SNAPSHOT.pcoa.variance_explained.PC1);
  assert.equal(evidenceValue(body, "beta.metric"), SNAPSHOT.beta.metric);
  assert.equal(evidenceValue(body, "integrity.valid"), SNAPSHOT.integrity.valid);
  const taxonomyKeys = Object.keys(SNAPSHOT.taxonomy.by_feature).slice(0, 3);
  for (const key of taxonomyKeys) {
    assert.equal(evidenceValue(body, `taxonomy.by_feature.${key}.taxon`), SNAPSHOT.taxonomy.by_feature[key].taxon);
  }
  assert.ok(body.observations.some((item) => item.includes("34 samples and 702 ASVs")));

  const text = JSON.stringify(body);
  assert.equal(text.includes("p = "), false);
  assert.equal(/\bp\s*[=<>]\s*0?\./.test(text), false);
  assert.equal(text.includes("10.1038/"), false);
  assert.equal(text.includes("fabricated"), false);
  assert.equal(text.includes("Faecalibacterium_prausnitzii_subsp_new_species"), false);
  assert.ok(state.calls.every((call) => call.kind === "all"), "interpretation performed a write");
});

test("statistical findings are empty and unavailable items are explicit", async () => {
  const { db } = await seeded();
  const body = await (await onInterpret({ request: post({ run_id: RUN, question: "Is one group different?" }),
    env: mockAIEnv(db) })).json();
  assert.deepEqual(body.statistical_findings, []);
  assert.deepEqual(body.hypotheses, []);
  for (const field of ["faith_pd", "statistical_significance", "group_labels"]) {
    assert.ok(body.unavailable.some((item) => item.field.endsWith(field) && item.value === "not available"), field);
  }
  assert.match(body.unavailable.find((item) => item.field === "statistical_significance").reason,
    /no p-value|no test was run/i);
  assert.match(body.interpretations.join(" "), /No statistical test was run/i);
  assert.match(body.answer_scope, /Stored artifact only/i);
  assert.match(body.answer_scope, /question only selected which stored fields/i);
  assert.ok(body.limitations.some((item) => /nothing was executed|no new execution/i.test(item)));
  assert.ok(body.limitations.some((item) => SNAPSHOT.limitations.includes(item)));
});

test("a missing run is reported honestly, without a reconstructed result", async () => {
  const { db } = await seeded();
  const response = await onInterpret({ request: post({ run_id: MISSING }), env: mockAIEnv(db) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.deterministic, true);
  assert.equal(body.status, "not_available");
  assert.deepEqual(body.evidence, []);
  assert.deepEqual(body.statistical_findings, []);
  assert.equal(body.unavailable.some((item) => item.field === "stored_result"), true);
  assert.match(body.answer_scope, /No stored artifact was available/i);
});

test("run id and method validation is bounded", async () => {
  const { db } = await seeded();
  const env = mockAIEnv(db);
  assert.equal((await onInterpret({ request: post({ run_id: "job_short" }), env })).status, 400);
  assert.equal((await onInterpret({ request: post({}), env })).status, 400);
  assert.equal((await onInterpret({ request: post({ run_id: RUN, question: 42 }), env })).status, 400);
  const method = await onInterpret({ request: post(undefined, "GET"), env });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("Allow"), "POST");
});
