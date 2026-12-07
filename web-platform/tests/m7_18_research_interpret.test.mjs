// M7.18.1 stored-result interpretation tests. The genuine Moving Pictures
// snapshot is seeded into a fake D1 exactly as an existing stored row; every
// private read uses a real in-process Better Auth human session whose owner
// matches a migration-0014-shaped ownership row. Synthetic statistical fields
// below are explicitly labelled TEST DOUBLES, never real results.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { onIdentity, onInterpret } from "../functions/api/assistant/research.js";
import { handleResult } from "../functions/api/ai/workflows/microbiome/engine.js";
import { requireHumanPrincipal } from "../functions/api/auth/_lib.js";
import { createFetch, handlers } from "../worker.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { humanSession, humanHeaders } from "./helpers/human-session.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT = JSON.parse(readFileSync(resolve(HERE, "..", "public", "preview", "m715-result-snapshot.json"), "utf8"));
const BASE = "https://m7181-interpret.test";
const RUN = "job_a8817e35d7534d98";          // the explicit public demo run id
const PRIVATE_RUN = "job_bbbbbbbbbbbbbbbb";   // test fixture, no scientific claim
const OTHER_RUN = "job_cccccccccccccccc";     // test fixture, no scientific claim

function runRow(runId, result = SNAPSHOT) {
  return {
    public_id: runId, input_sha256: SNAPSHOT.input_sha256,
    metadata_sha256: SNAPSHOT.metadata_sha256, state: SNAPSHOT.status,
    plan_id: SNAPSHOT.plan_id, run_id: runId, state_json: "{}",
    result_json: result === null ? null : JSON.stringify({ ...result, run_id: runId }),
    created_at: "2026-11-29T00:00:00.000Z", completed_at: null
  };
}

function seedOwnership(state, runId, owner, isDemo = 0) {
  (state.tables.microbiome_run_ownership ??= []).push({
    run_id: runId, owner, project_id: null, is_demo: isDemo
  });
}

async function fixture({ runId = PRIVATE_RUN, result = SNAPSHOT, withOwnership = true,
  withRun = true, isDemo = false, label = "m7181-owner" } = {}) {
  const { db, state } = createFakeD1AI({
    microbiome_runs: withRun ? [runRow(runId, result)] : [],
    microbiome_run_ownership: []
  });
  const env = mockAIEnv(db);
  const session = await humanSession(env, { origin: BASE, label });
  if (withOwnership) seedOwnership(state, runId, isDemo ? null : session.owner, isDemo ? 1 : 0);
  return { env, state, session };
}

function post(payload, headers = {}, method = "POST") {
  return new Request(`${BASE}/api/assistant/interpret`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
}

function evidenceValue(body, field) {
  return body.evidence.find((item) => item.field === field)?.value;
}

// Every denied response must be free of scientific fields AND values, not just
// free of a particular success status.
function assertNoScientificData(raw) {
  for (const key of ["asv", "alpha", "beta", "pcoa", "taxonomy", "integrity",
    "sample_count", "feature_count", "shannon", "statistical_findings"]) {
    assert.equal(raw.includes(key), false, `denied body leaked field ${key}: ${raw}`);
  }
  for (const value of [String(SNAPSHOT.asv.sample_count), String(SNAPSHOT.asv.feature_count),
    String(SNAPSHOT.alpha.samples[0].shannon), SNAPSHOT.alpha.samples[0].sample_id]) {
    assert.equal(raw.includes(value), false, `denied body leaked value ${value}: ${raw}`);
  }
}

async function assertDenied(response, status, code) {
  assert.equal(response.status, status);
  const raw = await response.text();
  assertNoScientificData(raw);
  const body = JSON.parse(raw);
  if (code) assert.equal(body.code, code);
  return body;
}

test("verified owner reads exact genuine Moving Pictures values, with no invented ones", async () => {
  const { env, session, state } = await fixture();
  const response = await onInterpret({
    request: post({ run_id: PRIVATE_RUN }, humanHeaders(session)), env
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.deterministic, true);
  assert.equal(body.run_id, PRIVATE_RUN);
  assert.equal(body.status, "succeeded");
  assert.equal(body.access, "private_owner");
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
  assert.deepEqual(body.statistical_findings, []);
  const text = JSON.stringify(body);
  assert.equal(/\bp\s*[=<>]\s*0?\./.test(text), false);
  assert.equal(text.includes("10.1038/"), false);
  assert.equal(text.includes("fabricated"), false);
  assert.equal(text.includes("Faecalibacterium_prausnitzii_subsp_new_species"), false);
  assert.ok(state.calls.every((call) => call.kind === "all"), "interpretation performed a write");
});

test("statistical findings and unavailable items stay explicit for the real snapshot", async () => {
  const { env, session } = await fixture();
  const body = await (await onInterpret({ request: post({ run_id: PRIVATE_RUN, question: "Is one group different?" },
    humanHeaders(session)), env })).json();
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
});

test("anonymous private run is 401 with no scientific field or value", async () => {
  const { env } = await fixture();
  const body = await assertDenied(await onInterpret({ request: post({ run_id: PRIVATE_RUN }), env }),
    401, "sign_in_required");
  assert.equal(body.access, "private");
});

test("operator token alone cannot interpret a private run", async () => {
  const { env } = await fixture();
  await assertDenied(await onInterpret({
    request: post({ run_id: PRIVATE_RUN }, { "X-Agent-Token": "test-agent-token" }), env
  }), 401, "sign_in_required");
});

test("a different verified researcher gets 403 with no scientific field or value", async () => {
  const first = await fixture();
  // A separate env scopes a separate in-process Better Auth user. The row
  // remains owned by the first researcher (TEST DOUBLE ownership data).
  const { db, state } = createFakeD1AI({ microbiome_runs: [runRow(PRIVATE_RUN)], microbiome_run_ownership: [] });
  const otherEnv = mockAIEnv(db);
  const other = await humanSession(otherEnv, { origin: BASE, label: "m7181-other-researcher" });
  seedOwnership(state, PRIVATE_RUN, first.session.owner, 0);
  assert.notEqual(other.owner, first.session.owner);
  await assertDenied(await onInterpret({
    request: post({ run_id: PRIVATE_RUN }, humanHeaders(other)), env: otherEnv
  }), 403, "no_access");
});

test("explicit public demo is 200 public_demo without a session", async () => {
  const { env } = await fixture({ runId: RUN, isDemo: true });
  const response = await onInterpret({ request: post({ run_id: RUN }), env });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.access, "public_demo");
  assert.equal(evidenceValue(body, "asv.sample_count"), SNAPSHOT.asv.sample_count);
});

test("the literal demo id without an is_demo row is denied", async () => {
  const { env } = await fixture({ runId: RUN, isDemo: false });
  // The gate requires the stored is_demo = 1 row; without it the literal id
  // grants nothing (403 no_access).
  await assertDenied(await onInterpret({ request: post({ run_id: RUN }), env }), 403, "no_access");
});

test("unknown or unowned runs never disclose private data", async () => {
  // Authorized owner, but no stored result row: the genuine handler returns
  // 404, which is propagated instead of being flattened into a fake result.
  const owned = await fixture({ runId: OTHER_RUN, withRun: false });
  const missing = await onInterpret({
    request: post({ run_id: OTHER_RUN }, humanHeaders(owned.session)), env: owned.env
  });
  assert.equal(missing.status, 404);
  assertNoScientificData(await missing.text());

  // No ownership row at all fails closed before the result row is read.
  const noRow = await fixture({ withOwnership: false });
  await assertDenied(await onInterpret({
    request: post({ run_id: PRIVATE_RUN }, humanHeaders(noRow.session)), env: noRow.env
  }), 403, "no_access");
});

test("expired or invalid session cookies are 401", async () => {
  const { env } = await fixture();
  await assertDenied(await onInterpret({
    request: post({ run_id: PRIVATE_RUN }, { cookie: "better-auth.session_token=invalid" }), env
  }), 401, "sign_in_required");
});

test("interpret parity with the M7.16B handleResult gate", async () => {
  const { env, session } = await fixture();
  const request = post({ run_id: PRIVATE_RUN }, humanHeaders(session));
  const resolver = (req, currentEnv) => requireHumanPrincipal(request, env);
  const direct = await handleResult(
    new Request(`${BASE}/api/ai/workflows/microbiome/result?run_id=${PRIVATE_RUN}`), env,
    { principalResolver: resolver }
  );
  assert.equal(direct.status, 200);
  const viaAssistant = await onInterpret({ request, env });
  assert.equal(viaAssistant.status, 200);
  assert.equal((await viaAssistant.json()).access, "private_owner");

  const anonymousRequest = post({ run_id: PRIVATE_RUN });
  const anonResolver = (req, currentEnv) => requireHumanPrincipal(anonymousRequest, env);
  const anonDirect = await handleResult(
    new Request(`${BASE}/api/ai/workflows/microbiome/result?run_id=${PRIVATE_RUN}`), env,
    { principalResolver: anonResolver }
  );
  assert.equal(anonDirect.status, 401);
  const anonBody = await assertDenied(await onInterpret({ request: anonymousRequest, env }), 401, "sign_in_required");
  assert.equal(anonBody.access, "private");
});

test("409 stored-result absence becomes not_available with server-side access", async () => {
  const { env, session } = await fixture({ result: null });
  const response = await onInterpret({
    request: post({ run_id: PRIVATE_RUN }, humanHeaders(session)), env
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "not_available");
  assert.equal(body.access, "private_owner");
  assert.deepEqual(body.evidence, []);
  assert.deepEqual(body.statistical_findings, []);
  assert.match(body.answer_scope, /No stored artifact was available/i);
});

test("workspace run ids require human auth; malformed ids and method misuse fail closed", async () => {
  const { env } = await fixture();
  assert.equal((await onInterpret({ request: post({ run_id: "run_aaaaaaaaaaaaaaaa" }), env })).status, 401);
  assert.equal((await onInterpret({ request: post({ run_id: "run_short" }), env })).status, 400);
  assert.equal((await onInterpret({ request: post({ run_id: "job_short" }), env })).status, 400);
  assert.equal((await onInterpret({ request: post({}), env })).status, 400);
  const method = await onInterpret({ request: post(undefined, {}, "GET"), env });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("Allow"), "POST");
});

test("TEST DOUBLE statistical fields produce distinct p/q/adjusted-p labels", async () => {
  // TEST DOUBLE only: these test fields do NOT exist in the genuine snapshot.
  const doubles = {
    ...SNAPSHOT,
    statistical_tests: [{
      test: "TEST DOUBLE synthetic test",
      p_value: 0.01, q_value: 0.02, adjusted_p_value: 0.03, unknown_metric: 0.9
    }]
  };
  const { env, session } = await fixture({ result: doubles });
  const response = await onInterpret({
    request: post({ run_id: PRIVATE_RUN }, humanHeaders(session)), env
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  const labelled = body.statistical_findings.map((finding) => [finding.label, finding.value]);
  assert.deepEqual(labelled, [
    ["p-value", 0.01], ["q-value", 0.02], ["adjusted p-value", 0.03]
  ]);
  for (const finding of body.statistical_findings) {
    for (const field of ["field", "label", "value", "source", "text"]) {
      assert.ok(Object.hasOwn(finding, field), field);
    }
    assert.match(finding.text, new RegExp(finding.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(finding.text, /not computed or deemed significant/i);
  }
  assert.equal(body.statistical_findings.some((item) => item.value === 0.9), false);
  assert.equal(body.statistical_findings.length, 3);
});

test("/identity exposes only an opaque local namespace", async () => {
  const { env, session } = await fixture();
  const human = await onIdentity({ request: new Request(`${BASE}/api/assistant/identity`,
    { headers: humanHeaders(session) }), env });
  assert.equal(human.status, 200);
  const body = await human.json();
  assert.equal(body.authenticated, true);
  assert.equal(body.mode, "human_session");
  assert.match(body.account_scope, /^scope_[0-9a-f]{16}$/);
  assert.match(body.notice, /not an authorization token/i);
  const identityNotice = body.notice;
  const text = JSON.stringify(body);
  for (const forbidden of [session.userId, session.owner, session.cookie]) {
    assert.equal(text.includes(forbidden), false, `identity leaked ${forbidden}`);
  }
  assert.equal(text.includes("@"), false, "identity must not expose an email address");
  const again = await onIdentity({ request: new Request(`${BASE}/api/assistant/identity`,
    { headers: humanHeaders(session) }), env });
  assert.equal((await again.json()).account_scope, body.account_scope);

  const anonymous = await onIdentity({ request: new Request(`${BASE}/api/assistant/identity`), env });
  assert.equal(anonymous.status, 200);
  assert.deepEqual(await anonymous.json(), {
    authenticated: false, account_scope: null, mode: "anonymous",
    notice: identityNotice
  });

  const operator = await onIdentity({ request: new Request(`${BASE}/api/assistant/identity`,
    { headers: { "X-Agent-Token": "test-agent-token" } }), env });
  assert.equal((await operator.json()).account_scope, null);

  const unconfigured = await onIdentity({ request: new Request(`${BASE}/api/assistant/identity`,
    { headers: { cookie: "better-auth.session_token=x" } }), env: { AI_DB: env.AI_DB } });
  assert.equal(unconfigured.status, 503);
  assert.equal((await unconfigured.json()).code, "auth_unconfigured");
});

test("worker routing serves /api/assistant/identity without an asset fallback", async () => {
  const { env, session } = await fixture();
  const routedEnv = { ...env, ASSETS: { fetch: () => { throw new Error("asset fallback used"); } } };
  const fetch = createFetch(handlers);
  const response = await fetch(new Request(`${BASE}/api/assistant/identity`,
    { headers: humanHeaders(session) }), routedEnv);
  assert.equal(response.status, 200);
  assert.match((await response.json()).account_scope, /^scope_[0-9a-f]{16}$/);
});
