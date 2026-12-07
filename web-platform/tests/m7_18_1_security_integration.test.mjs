// M7.18.1 INDEPENDENT INTEGRATION REGRESSION (tester-created, no production code edited).
//
// Exercises the REAL Worker router (createFetch(handlers)) and the REAL
// handlers (onInterpret / onQuestion / onIdentity / onPlan / handleResult)
// against an in-memory fake D1 (tests/helpers/fake-d1.mjs) and REAL in-process
// Better Auth human sessions (tests/helpers/human-session.js). Migration-0014
// ownership rows are seeded so the genuine M7.16B gate actually runs.
//
// ALL run rows below are TEST DATA (synthetic public ids, no scientific claim).
// The genuine Moving Pictures snapshot is used as a stored-result fixture; the
// statistical test fields added in one test are CLEARLY LABELLED TEST DOUBLES
// and never presented as a real result. Access to a private result comes ONLY
// from the real server-side gate -- no fake successful private result is used.
// No provider, no outbound/paid call, no scientific job submission.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { onInterpret, onQuestion, onIdentity, onPlan, classifyQuestion } from "../functions/api/assistant/research.js";
import { handleResult } from "../functions/api/ai/workflows/microbiome/engine.js";
import { requireHumanPrincipal } from "../functions/api/auth/_lib.js";
import { createFetch, handlers } from "../worker.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { humanSession, humanHeaders } from "./helpers/human-session.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT = JSON.parse(readFileSync(resolve(HERE, "..", "public", "preview", "m715-result-snapshot.json"), "utf8"));
const BASE = "https://m7181-security-integration.test";

// TEST DATA public ids. DEMO_RUN is the migration-0014 allowlisted public demo.
const DEMO_RUN = "job_a8817e35d7534d98";
const PRIVATE_RUN = "job_bbbbbbbbbbbbbbbb"; // TEST DATA
const OTHER_RUN = "job_cccccccccccccccc";   // TEST DATA
const PROJECT = "proj_1111111111111111";    // TEST DATA

// Scientific field names that must NEVER appear in a denied response body.
const FORBIDDEN_FIELDS = ["asv", "alpha", "beta", "pcoa", "taxonomy", "integrity",
  "sample_count", "feature_count", "shannon", "statistical_findings"];
// Genuine values from the stored snapshot, used to detect value-level leakage.
const LEAK_VALUES = [
  String(SNAPSHOT.asv.sample_count), String(SNAPSHOT.asv.feature_count),
  String(SNAPSHOT.asv.total_assignable_reads), String(SNAPSHOT.asv.rep_seq_count),
  String(SNAPSHOT.alpha.samples[0].shannon), SNAPSHOT.alpha.samples[0].sample_id,
  Object.values(SNAPSHOT.taxonomy.by_feature)[0]?.taxon
].filter((value) => value !== undefined && value !== null && String(value).length > 0);

function runRow(runId, result = SNAPSHOT) {
  return {
    public_id: runId, input_sha256: SNAPSHOT.input_sha256,
    metadata_sha256: SNAPSHOT.metadata_sha256, state: SNAPSHOT.status,
    plan_id: SNAPSHOT.plan_id, run_id: runId, state_json: "{}",
    result_json: result === null ? null : JSON.stringify({ ...result, run_id: runId }),
    created_at: "2026-11-29T00:00:00.000Z", completed_at: null
  };
}

// Exact migration-0014 shape: run_id, owner, project_id, is_demo.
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
  // A genuine owned project row (TEST DATA) so /plans reaches the real
  // owner-scoped loader and classifier instead of failing with 404.
  (state.tables.projects ??= []).push({
    public_id: PROJECT, name: "M7.18.1 test study", owner: session.owner, settings_json: "{}",
    created_at: "2026-11-29T00:00:00.000Z", description: "TEST DATA", scientific_objective: "TEST DATA",
    status: "active", updated_at: null
  });
  // An ASSETS binding that throws proves no API request falls through to a
  // static asset; the router must dispatch every /api path to a real handler.
  const routedEnv = { ...env, ASSETS: { fetch: () => { throw new Error("static asset fallback used for an API route"); } } };
  return { env: routedEnv, state, session, routerFetch: createFetch(handlers) };
}

function post(path, payload, headers = {}, method = "POST") {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
}

function evidenceValue(body, field) {
  return body.evidence.find((item) => item.field === field)?.value;
}

// Inspect the RAW body: no scientific field name and no genuine value may
// appear in any denial, regardless of HTTP status.
function assertNoScientificLeak(raw) {
  for (const key of FORBIDDEN_FIELDS) {
    assert.equal(raw.includes(key), false, `denied body leaked field "${key}": ${raw}`);
  }
  for (const value of LEAK_VALUES) {
    const escaped = String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.equal(new RegExp(`\\b${escaped}\\b`).test(raw), false,
      `denied body leaked value "${value}": ${raw}`);
  }
}

async function assertDenied(response, status, code) {
  assert.equal(response.status, status, `expected ${status}, got ${response.status}`);
  const raw = await response.text();
  assertNoScientificLeak(raw);
  const body = JSON.parse(raw);
  if (code) assert.equal(body.code, code);
  return body;
}

async function interpretViaRouter(fetch, env, payload, headers = {}) {
  return fetch(post("/api/assistant/interpret", payload, headers), env, {});
}

// ---------------------------------------------------------------------------
// Core authorization matrix (each denied body is inspected for leakage).
// ---------------------------------------------------------------------------

test("Anonymous + private run -> 401 with zero scientific data", async () => {
  const { env, routerFetch } = await fixture();
  const body = await assertDenied(
    await interpretViaRouter(routerFetch, env, { run_id: PRIVATE_RUN }), 401, "sign_in_required");
  assert.equal(body.access, "private");
});

test("Operator token only + private run -> 401 with zero scientific data", async () => {
  const { env, routerFetch } = await fixture();
  await assertDenied(
    await interpretViaRouter(routerFetch, env, { run_id: PRIVATE_RUN }, { "X-Agent-Token": "test-agent-token" }),
    401, "sign_in_required");
});

test("Verified owner + private run -> 200 with genuine stored values and no writes", async () => {
  const { env, state, session, routerFetch } = await fixture();
  const response = await interpretViaRouter(routerFetch, env, { run_id: PRIVATE_RUN }, humanHeaders(session));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.access, "private_owner");
  assert.equal(body.status, "succeeded");
  assert.equal(evidenceValue(body, "asv.sample_count"), SNAPSHOT.asv.sample_count);
  assert.equal(evidenceValue(body, "asv.feature_count"), SNAPSHOT.asv.feature_count);
  assert.equal(evidenceValue(body, "alpha.samples[0].shannon"), SNAPSHOT.alpha.samples[0].shannon);
  assert.equal(evidenceValue(body, "pcoa.variance_explained.PC1"), SNAPSHOT.pcoa.variance_explained.PC1);
  assert.equal(evidenceValue(body, "integrity.valid"), SNAPSHOT.integrity.valid);
  assert.deepEqual(body.statistical_findings, []);
  assert.ok(state.calls.every((call) => call.kind === "all"), "interpretation performed a write");
});

test("Different verified researcher + private run -> 403 with zero scientific data", async () => {
  const first = await fixture();
  // A separate env/db scopes a separate in-process Better Auth user. The
  // migration-0014 row remains owned by the first researcher (TEST DATA).
  const { db, state } = createFakeD1AI({
    microbiome_runs: [runRow(PRIVATE_RUN)], microbiome_run_ownership: []
  });
  const otherEnv = mockAIEnv(db);
  const other = await humanSession(otherEnv, { origin: BASE, label: "m7181-other-researcher" });
  seedOwnership(state, PRIVATE_RUN, first.session.owner, 0);
  assert.notEqual(other.owner, first.session.owner);
  const routed = { ...otherEnv, ASSETS: { fetch: () => { throw new Error("asset fallback"); } } };
  await assertDenied(
    await interpretViaRouter(createFetch(handlers), routed, { run_id: PRIVATE_RUN }, humanHeaders(other)),
    403, "no_access");
});

test("Anonymous + explicit public demo (is_demo=1 allowlisted) -> 200 public_demo", async () => {
  const { env, routerFetch } = await fixture({ runId: DEMO_RUN, isDemo: true });
  const response = await interpretViaRouter(routerFetch, env, { run_id: DEMO_RUN });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.access, "public_demo");
  assert.equal(evidenceValue(body, "asv.sample_count"), SNAPSHOT.asv.sample_count);
});

test("Anonymous + unknown/unowned run -> same 401 as a private run (no existence oracle)", async () => {
  // M7.20 M-1 correction: an anonymous probe of a private run id and an
  // unknown id receive the identical sign_in_required response. The denial
  // carries no scientific field, value or ownership detail.
  const { env, routerFetch } = await fixture({ withOwnership: false, withRun: false });
  await assertDenied(
    await interpretViaRouter(routerFetch, env, { run_id: OTHER_RUN }), 401, "sign_in_required");
});

test("Authorized owner + run with no stored result -> 404, not a fake result", async () => {
  const { env, session, routerFetch } = await fixture({ withRun: false });
  await assertDenied(
    await interpretViaRouter(routerFetch, env, { run_id: PRIVATE_RUN }, humanHeaders(session)), 404);
});

test("Expired/invalid session + private run -> 401 with zero scientific data", async () => {
  const { env, routerFetch } = await fixture();
  await assertDenied(
    await interpretViaRouter(routerFetch, env, { run_id: PRIVATE_RUN },
      { cookie: "better-auth.session_token=invalid" }), 401, "sign_in_required");
});

// ---------------------------------------------------------------------------
// Genuine gate parity: M7.16B result endpoint vs assistant interpretation.
// ---------------------------------------------------------------------------

test("Owner: M7.16B result endpoint 200, and /interpret returns the same values (parity)", async () => {
  const { env, session, routerFetch } = await fixture();
  const verifiedRequest = post("/api/assistant/interpret", { run_id: PRIVATE_RUN }, humanHeaders(session));
  const resolver = (req, currentEnv) => requireHumanPrincipal(verifiedRequest, env);
  const direct = await handleResult(
    new Request(`${BASE}/api/ai/workflows/microbiome/result?run_id=${PRIVATE_RUN}`), env,
    { principalResolver: resolver });
  assert.equal(direct.status, 200);
  const directBody = await direct.json();

  const viaAssistant = await interpretViaRouter(routerFetch, env, { run_id: PRIVATE_RUN }, humanHeaders(session));
  assert.equal(viaAssistant.status, 200);
  const assistantBody = await viaAssistant.json();
  assert.equal(assistantBody.access, "private_owner");
  for (const [field, value] of [
    ["asv.sample_count", directBody.result?.asv?.sample_count],
    ["asv.feature_count", directBody.result?.asv?.feature_count],
    ["alpha.samples[0].shannon", directBody.result?.alpha?.samples?.[0]?.shannon],
    ["integrity.valid", directBody.result?.integrity?.valid]
  ]) {
    if (value !== undefined) assert.equal(evidenceValue(assistantBody, field), value, `parity mismatch: ${field}`);
  }
});

// ---------------------------------------------------------------------------
// Grammar / fail-closed behaviour.
// ---------------------------------------------------------------------------

test("workspace run ids require a human session; malformed ids and missing run_id fail closed", async () => {
  const { env, routerFetch } = await fixture();
  for (const bad of ["job_short", "job_ZZZZZZZZZZZZZZZZ", "run_short", "not-an-id"]) {
    const response = await interpretViaRouter(routerFetch, env, { run_id: bad });
    assert.equal(response.status, 400, `bad run id ${bad}`);
    assertNoScientificLeak(await response.text());
  }
  const anonymousWorkspaceRun = await interpretViaRouter(routerFetch, env, { run_id: "run_aaaaaaaaaaaaaaaa" });
  assert.equal(anonymousWorkspaceRun.status, 401);
  assertNoScientificLeak(await anonymousWorkspaceRun.text());
  assert.equal((await interpretViaRouter(routerFetch, env, {})).status, 400);

  // A stored private row whose migration-0014 ownership row is absent -> 403.
  const noRow = await fixture({ withOwnership: false });
  await assertDenied(
    await interpretViaRouter(noRow.routerFetch, noRow.env, { run_id: PRIVATE_RUN }, humanHeaders(noRow.session)),
    403, "no_access");

  // The literal demo id without an is_demo=1 row grants nothing.
  const fakeDemo = await fixture({ runId: DEMO_RUN, isDemo: false });
  await assertDenied(
    await interpretViaRouter(fakeDemo.routerFetch, fakeDemo.env, { run_id: DEMO_RUN }), 403, "no_access");
});

// ---------------------------------------------------------------------------
// Questions: human required; no project evidence for projectless briefs.
// ---------------------------------------------------------------------------

test("Questions: anonymous projectless and with-project both 401; human projectless 200 with no project evidence", async () => {
  const { env, session, routerFetch } = await fixture();
  await assertDenied(
    await routerFetch(post("/api/assistant/questions", { question: "what should I sequence?" }), env, {}), 401);
  await assertDenied(
    await routerFetch(post("/api/assistant/questions", { question: "compare groups", project: PROJECT }), env, {}), 401);

  const human = await routerFetch(post("/api/assistant/questions", { question: "what should I sequence?" },
    humanHeaders(session)), env, {});
  assert.equal(human.status, 200);
  const body = await human.json();
  assert.equal(body.deterministic, true);
  assert.deepEqual(body.evidence.from_project, []);
  assert.deepEqual(body.evidence.from_dataset, []);
  assert.equal(JSON.stringify(body).includes(PROJECT), false, "projectless brief carried project evidence");
  assert.match(body.notice, /no project data/i);
});

// ---------------------------------------------------------------------------
// Identity: opaque scope only, no identity/credential material.
// ---------------------------------------------------------------------------

test("/identity returns only an opaque local scope (no userId, email, token or cookie)", async () => {
  const { env, session, routerFetch } = await fixture();
  const human = await routerFetch(new Request(`${BASE}/api/assistant/identity`, { headers: humanHeaders(session) }), env, {});
  assert.equal(human.status, 200);
  const body = await human.json();
  assert.equal(body.authenticated, true);
  assert.equal(body.mode, "human_session");
  assert.match(body.account_scope, /^scope_[0-9a-f]{16}$/);
  const text = JSON.stringify(body);
  for (const forbidden of [session.userId, session.owner, session.cookie, "@"]) {
    assert.equal(text.includes(forbidden), false, `identity leaked ${forbidden}`);
  }
  const anon = await routerFetch(new Request(`${BASE}/api/assistant/identity`), env, {});
  assert.deepEqual(await anon.json(), {
    authenticated: false, account_scope: null, mode: "anonymous", notice: body.notice
  });
});

// ---------------------------------------------------------------------------
// Scientific honesty: TEST DOUBLE q-values, taxa_association plan, real snapshot.
// ---------------------------------------------------------------------------

test("TEST DOUBLE statistical fields keep distinct p / q / adjusted-p labels and verbatim values", async () => {
  // CLEARLY LABELLED TEST DOUBLE fields -- these do NOT exist in the genuine
  // Moving Pictures snapshot and are never presented as a real result.
  const testDouble = {
    ...SNAPSHOT,
    statistical_tests: [{ test: "TEST DOUBLE synthetic test",
      p_value: 0.01, q_value: 0.02, adjusted_p_value: 0.03, unknown_metric: 0.9 }]
  };
  const { env, session, routerFetch } = await fixture({ result: testDouble });
  const response = await interpretViaRouter(routerFetch, env,
    { run_id: PRIVATE_RUN, question: "is one group different?" }, humanHeaders(session));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.statistical_findings.map((finding) => [finding.label, finding.value]), [
    ["p-value", 0.01], ["q-value", 0.02], ["adjusted p-value", 0.03]
  ]);
  assert.equal(body.statistical_findings.some((finding) => finding.value === 0.9), false,
    "unknown metric was relabelled as a statistical value");
  for (const finding of body.statistical_findings) {
    assert.match(finding.text, new RegExp(finding.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(finding.text, /not computed or deemed significant/i);
  }
});

test("taxa_association plan is blocked/incomplete with no BLASTN or taxonomy steps", async () => {
  // REALISTIC phrasings must both be blocked. Do NOT replace these with weak
  // keyword-free phrasings to get a green result: group/correlation wording is
  // exactly the case a real researcher would use.
  for (const question of [
    "Which taxa are associated with the treatment group?",
    "Is there a correlation between taxa abundance and treatment?"
  ]) {
    const { env, session, routerFetch } = await fixture();
    assert.equal(classifyQuestion(question), "taxa_association", `misclassified: ${question}`);
    const response = await routerFetch(post("/api/assistant/plans", {
      question, project: PROJECT
    }, humanHeaders(session)), env, {});
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, "blocked", `not blocked: ${question}`);
    assert.equal(body.plan_status, "incomplete", `not incomplete: ${question}`);
    assert.deepEqual(body.steps, []);
    const allText = JSON.stringify(body);
    for (const forbidden of ["ncbi.blastn", "microbiome-16s.taxonomy", "BLASTN", "taxonomy verdict"]) {
      assert.equal(allText.includes(forbidden), false,
        `taxa_association plan offered ${forbidden} for: ${question}`);
    }
    for (const needed of ["per-feature abundance table", "sample metadata", "group/explanatory variable"]) {
      assert.ok(body.required_inputs.some((item) => item.includes(needed)), `missing required input ${needed}`);
    }
    assert.equal(body.execution.submitted, false);
  }
});

test("Genuine Moving Pictures snapshot interpretation has empty statistical findings", async () => {
  const { env, session, routerFetch } = await fixture();
  const response = await interpretViaRouter(routerFetch, env,
    { run_id: PRIVATE_RUN, question: "Is one group significantly different?" }, humanHeaders(session));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.statistical_findings, []);
  assert.deepEqual(body.hypotheses, []);
  assert.ok(body.unavailable.some((item) => item.field.endsWith("statistical_significance")));
});

// ---------------------------------------------------------------------------
// No outbound network: stub global fetch to throw and confirm zero calls.
// ---------------------------------------------------------------------------

test("No outbound fetch is invoked by any gated flow (global fetch stubbed to throw)", async () => {
  // Build every fixture/session FIRST, then stub the network seam so no
  // legitimate in-process Better Auth setup is mistaken for an outbound call.
  const owner = await fixture();
  const noRow = await fixture({ withOwnership: false });
  const demo = await fixture({ runId: DEMO_RUN, isDemo: true });
  const originalFetch = globalThis.fetch;
  let outboundCalls = 0;
  globalThis.fetch = async () => { outboundCalls += 1; throw new Error("OUTBOUND FETCH BLOCKED"); };
  try {
    await interpretViaRouter(owner.routerFetch, owner.env, { run_id: PRIVATE_RUN });                       // 401
    await interpretViaRouter(owner.routerFetch, owner.env, { run_id: PRIVATE_RUN }, { "X-Agent-Token": "test-agent-token" }); // 401
    await interpretViaRouter(owner.routerFetch, owner.env, { run_id: PRIVATE_RUN }, humanHeaders(owner.session));            // 200
    await interpretViaRouter(noRow.routerFetch, noRow.env, { run_id: PRIVATE_RUN }, humanHeaders(noRow.session));            // 403
    await interpretViaRouter(demo.routerFetch, demo.env, { run_id: DEMO_RUN });                            // 200 public_demo
    await owner.routerFetch(post("/api/assistant/questions", { question: "what next?" }, humanHeaders(owner.session)), owner.env, {});
    await owner.routerFetch(new Request(`${BASE}/api/assistant/identity`, { headers: humanHeaders(owner.session) }), owner.env, {});
    await owner.routerFetch(post("/api/assistant/plans", { question: "profile my reads", project: PROJECT },
      humanHeaders(owner.session)), owner.env, {});
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(outboundCalls, 0, "an outbound fetch was attempted during a gated flow");
});

// ---------------------------------------------------------------------------
// Every denial in one matrix: inspect each response body for leakage.
// ---------------------------------------------------------------------------

test("Matrix: every denied response body is free of scientific fields and values", async () => {
  const cases = [];
  const owner = await fixture();
  cases.push(["anonymous private", await interpretViaRouter(owner.routerFetch, owner.env, { run_id: PRIVATE_RUN }), 401]);
  cases.push(["operator private", await interpretViaRouter(owner.routerFetch, owner.env,
    { run_id: PRIVATE_RUN }, { "X-Agent-Token": "test-agent-token" }), 401]);
  cases.push(["invalid cookie", await interpretViaRouter(owner.routerFetch, owner.env,
    { run_id: PRIVATE_RUN }, { cookie: "better-auth.session_token=invalid" }), 401]);
  cases.push(["anonymous workspace run", await interpretViaRouter(owner.routerFetch, owner.env, { run_id: "run_aaaaaaaaaaaaaaaa" }), 401]);
  const noRow = await fixture({ withOwnership: false });
  cases.push(["unowned private", await interpretViaRouter(noRow.routerFetch, noRow.env,
    { run_id: PRIVATE_RUN }, humanHeaders(noRow.session)), 403]);
  cases.push(["anonymous questions", await owner.routerFetch(
    post("/api/assistant/questions", { question: "x" }), owner.env, {}), 401]);
  for (const [label, responsePromise, expected] of cases) {
    const response = await responsePromise;
    assert.equal(response.status, expected, `${label}: status ${response.status}`);
    assertNoScientificLeak(await response.text());
  }
});
