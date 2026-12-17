// M7.16C: server-side ownership hardening of the LEGACY AI run surface.
// Offline only: real in-memory SQLite with ALL migrations (Wrangler-ordered),
// real Better Auth signed sessions, real createFetch(handlers) router. No
// provider calls, no R2, no remote D1, no credentials and no job submission.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createFetch, handlers } from "../worker.js";
import { createAuth } from "../functions/api/auth/config.js";
import { operatorOwner } from "../functions/api/auth/_lib.js";
import { hashInput, SQL as AI_SQL } from "../functions/api/ai/_lib.js";
import { PUBLIC_DEMO_RUN_ID } from "../functions/api/ai/workflows/microbiome/ownership.js";
import { PUBLIC_DATASETS } from "../public/js/microbiome-zip.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://m7-16c-legacy-security.test";
const workerFetch = createFetch(handlers);
const MIGRATIONS = readdirSync(path.join(ROOT, "migrations")).filter((name) => name.endsWith(".sql")).sort();

const RUN = "job_1111111111111111";
const OTHER_RUN = "job_2222222222222222";
const UNOWNED_RUN = "job_3333333333333333";
const MISSING_RUN = "job_4444444444444444";
const PLAN = "plan_1111111111111111";
const OTHER_PLAN = "plan_2222222222222222";
const DATASET = "ds_1111111111111111";
const OPERATOR_TOKEN = "m7-16c-operator-token";

const MARKERS = Object.freeze({
  artifact: "FIXTURE-ONLY-ARTIFACT-SCIENTIFIC-CONTENT",
  report: "FIXTURE-ONLY-STORED-REPORT-HTML",
  provenance: "fixture-only-provenance-output",
  result: "fixture-only-result-explanation",
  plan: "fixture-only-plan-step",
  execution: "fixture-only-execution-metadata",
  validation: "fixture-only-validation-flag"
});
const ALL_MARKERS = Object.values(MARKERS);

function makeDb() {
  const raw = new DatabaseSync(":memory:");
  for (const file of MIGRATIONS) raw.exec(readFileSync(path.join(ROOT, "migrations", file), "utf8"));
  return {
    raw,
    prepare(sql) {
      const stmt = raw.prepare(sql);
      let values = [];
      return {
        bind(...bound) { values = bound; return this; },
        async all() { return { success: true, results: stmt.all(...values) }; },
        async run() {
          const info = stmt.run(...values);
          return { success: true, meta: { changes: Number(info.changes ?? 0) } };
        },
        async first() { return stmt.get(...values) ?? null; }
      };
    }
  };
}

test("InterProScan poll limiter migration adds persistent per-run poll state", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const file of MIGRATIONS) {
      db.exec(readFileSync(path.join(ROOT, "migrations", file), "utf8"));
    }
    const columns = db.prepare("PRAGMA table_info(protein_runs)").all().map((row) => row.name);
    for (const column of ["last_polled_at_ms", "poll_window_started_at_ms", "poll_count"]) {
      assert.ok(columns.includes(column), `missing protein_runs.${column}`);
    }
    const pollCount = db.prepare("SELECT dflt_value FROM pragma_table_info('protein_runs') WHERE name = 'poll_count'").get();
    assert.equal(pollCount?.dflt_value, "0");
    const index = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_protein_runs_poll_window'").get();
    assert.equal(index?.name, "idx_protein_runs_poll_window");
  } finally {
    db.close();
  }
});

test("InterProScan poll reservation SQL enforces cadence and per-run ten-minute caps in real SQLite", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const file of MIGRATIONS) {
      db.exec(readFileSync(path.join(ROOT, "migrations", file), "utf8"));
    }
    const firstRun = "job_aaaaaaaaaaaaaaaa";
    const secondRun = "job_bbbbbbbbbbbbbbbb";
    const createdAt = "2026-12-16T00:00:00.000Z";
    const insert = db.prepare("INSERT INTO protein_runs (public_id, md5, route, provider_job_id, state, created_at) VALUES (?, ?, ?, ?, ?, ?)");
    insert.run(firstRun, "A".repeat(32), "iprscan6", "iprscan6-first", "running", createdAt);
    insert.run(secondRun, "B".repeat(32), "iprscan6", "iprscan6-second", "running", createdAt);

    const firstPollAt = Date.parse("2026-12-16T00:00:00.000Z");
    const poll = (runId, now) => db.prepare(AI_SQL.reserveProteinPoll).run(
      now,
      now - 10 * 60 * 1000,
      now,
      now - 10 * 60 * 1000,
      runId,
      now - 5000,
      now - 10 * 60 * 1000,
      24
    );

    assert.equal(Number(poll(firstRun, firstPollAt).changes), 1, "the first poll is reserved");
    assert.equal(Number(poll(firstRun, firstPollAt + 1000).changes), 0,
      "a second status check inside five seconds is rejected");
    assert.equal(Number(poll(secondRun, firstPollAt + 1000).changes), 1,
      "poll limits are isolated by protein run");

    // Reach exactly 24 reservations, spaced at the minimum permitted cadence.
    for (let index = 1; index < 24; index += 1) {
      assert.equal(Number(poll(firstRun, firstPollAt + index * 5000).changes), 1,
        `reservation ${index + 1} is within the per-run ten-minute allowance`);
    }
    assert.equal(Number(poll(firstRun, firstPollAt + 24 * 5000).changes), 0,
      "the 25th status contact in the same ten-minute window is rejected");

    const capped = db.prepare("SELECT last_polled_at_ms, poll_window_started_at_ms, poll_count FROM protein_runs WHERE public_id = ?").get(firstRun);
    assert.equal(capped.last_polled_at_ms, firstPollAt + 23 * 5000);
    assert.equal(capped.poll_window_started_at_ms, firstPollAt);
    assert.equal(capped.poll_count, 24);

    const resetAt = firstPollAt + 10 * 60 * 1000;
    assert.equal(Number(poll(firstRun, resetAt).changes), 1,
      "the per-run window resets when its ten-minute lifetime expires");
    const reset = db.prepare("SELECT last_polled_at_ms, poll_window_started_at_ms, poll_count FROM protein_runs WHERE public_id = ?").get(firstRun);
    assert.equal(reset.last_polled_at_ms, resetAt);
    assert.equal(reset.poll_window_started_at_ms, resetAt);
    assert.equal(reset.poll_count, 1);
  } finally {
    db.close();
  }
});

function makeEnv(db, secret = randomBytes(32).toString("hex"), providerCalls = []) {
  return {
    BLAST_DB: db.raw,
    AI_DB: db,
    BETTER_AUTH_SECRET: secret,
    AUTH_ENABLED: "true",
    AI_AGENT_TOKEN: OPERATOR_TOKEN,
    AI_EXECUTION_MODE: "mock",
    GALAXY_ENABLED: "true",
    GALAXY_BASE_URL: "https://m7-16c-galaxy.invalid",
    GALAXY_API_KEY: "MOCK-KEY-NOT-A-REAL-SECRET",
    FETCH_IMPL: async (input) => {
      providerCalls.push(String(input));
      throw new Error(`unexpected provider call in M7.16C tests: ${String(input)}`);
    }
  };
}

async function signUp(env, label) {
  const auth = createAuth(env, { baseURL: BASE });
  const email = `${label}-${randomBytes(4).toString("hex")}@example.invalid`;
  const response = await auth.handler(new Request(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ name: label, email, password: `Pw!${randomBytes(12).toString("hex")}` })
  }));
  await assertStatus(response, 200);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
  assert.ok(session?.user?.id);
  return { cookie, userId: String(session.user.id), owner: `usr_${session.user.id}` };
}

function request(method, urlPath, body, headers = {}) {
  const init = { method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`${BASE}${urlPath}`, init);
}

async function call(env, method, urlPath, body, headers) {
  return workerFetch(request(method, urlPath, body, headers), env, {});
}

async function assertStatus(response, expected) {
  if (response.status !== expected) {
    assert.fail(`expected ${expected}, got ${response.status}: ${await response.clone().text()}`);
  }
}

function assertNoDisclosure(text, label = "denied response") {
  for (const marker of ALL_MARKERS) {
    assert.equal(text.includes(marker), false, `${label} leaked ${marker}`);
  }
  for (const field of ['"artifacts"', '"plan_json"', '"report_html"', '"result_json"', '"steps"']) {
    assert.equal(text.includes(field), false, `${label} leaked ${field}`);
  }
}

async function readDenied(response, status, code) {
  const text = await response.clone().text();
  assert.equal(response.status, status, `expected ${status}, got ${response.status}: ${text}`);
  const body = JSON.parse(text);
  assertNoDisclosure(text);
  assert.equal(body.code, code);
  return body;
}

// ------------------------------------------------------------------ fixtures

function seedLegacyRun(db, { runId = RUN, planId = PLAN, owner = null, datasetId = DATASET,
  withOwner = true, withReport = true } = {}) {
  const now = "2026-11-29T00:00:00.000Z";
  if (withOwner) {
    db.raw.prepare(`INSERT INTO projects (public_id, name, owner, created_at) VALUES (?, ?, ?, ?)`)
      .run("proj_1111111111111111", "fixture project", owner, now);
  }
  db.raw.prepare(`INSERT INTO datasets (public_id, project_id, filename, sha256, size_bytes, mime, storage_ref, fasta_text, created_at, owner)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(datasetId, withOwner ? "proj_1111111111111111" : null,
    "fixture.fasta", "a".repeat(64), 12, "text/plain", "fixture", ">fixture\nACGT\n", now, withOwner ? owner : null);
  db.raw.prepare(`INSERT INTO ai_requests (public_id, project_id, dataset_id, raw_text, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(`req_${runId.slice(4)}`, withOwner ? "proj_1111111111111111" : null,
    datasetId, "fixture request", now);
  const requestId = `req_${runId.slice(4)}`;
  db.raw.prepare(`INSERT INTO plans (public_id, request_id, version, plan_json, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(planId, requestId, 1, JSON.stringify({
    plan_id: planId, request_id: requestId, goal: "fixture legacy run",
    workflow_type: "phylogenetics", domain: "phylogenetics", intent: "phylogenetics",
    confidence: 0.8, created_at: now,
    steps: [{ id: "step_1", order: 1, tool_id: "sequence-stats.profile", backend: "local-python",
      params: {}, inputs: [], external_egress: false, consent_required: false, estimated_seconds: 1 }],
    external_services: [], consents_required: [], limitations: []
  }), now);
  db.raw.prepare(`INSERT INTO jobs (public_id, plan_id, step_id, status, tool_id, params_json,
    inputs_json, consent_json, backend, agent_id, attempts, timeout_s, execution_mode,
    created_at, started_at, finished_at, result_json, validation_json, provenance_json, report_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(runId, planId, "step_1",
    "succeeded", "mafft", JSON.stringify({ marker: MARKERS.execution }),
    JSON.stringify({ dataset_id: datasetId, marker: MARKERS.execution }), "{}", "local-python",
    "fixture-agent", 1, 120, "mock", now, now, now,
    JSON.stringify({ marker: MARKERS.result }),
    JSON.stringify({ status: "pass", flags: [MARKERS.validation] }),
    JSON.stringify({ tool: { id: MARKERS.provenance }, input: { dataset_id: datasetId, sha256: "a".repeat(64) } }),
    JSON.stringify({ report_url: `/api/ai/runs/${runId}/report` }));
  db.raw.prepare(`INSERT INTO artifacts (public_id, run_id, name, kind, storage_ref, sha256, bytes, mime, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(`art_${runId.slice(4)}`, runId, "fixture.tsv", "alignment",
    "fixture", "b".repeat(64), 40, "text/plain", MARKERS.artifact, now);
  if (withReport) {
    db.raw.prepare(`INSERT INTO report_runs (public_id, plan_id, job_id, report_ref, report_html, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(`run_${runId.slice(4)}`, planId, runId, "fixture", MARKERS.report, now);
  }
}

function seedMicrobiomeRun(db, { runId = RUN, owner = null, isDemo = 0, withOwnership = true,
  state = "succeeded", stateJson = null } = {}) {
  const now = "2026-11-29T00:00:00.000Z";
  const planId = `plan_${runId.slice(4)}`;
  db.raw.prepare(`INSERT INTO plans (public_id, request_id, version, plan_json, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(planId, `req:${runId}`, 1, JSON.stringify({ workflow_type: "microbiome", goal: "fixture", steps: [] }), now);
  db.raw.prepare(`INSERT INTO jobs (public_id, plan_id, step_id, status, tool_id, params_json,
    inputs_json, consent_json, backend, agent_id, attempts, timeout_s, execution_mode,
    created_at, started_at, finished_at, result_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(runId, planId, "report", state,
    "microbiome.report", "{}", "{}", "{}", "galaxy", "microbiome-worker", 1, 120, "mock", now, now, now,
    JSON.stringify({ status: state, report: MARKERS.result }));
  db.raw.prepare(`INSERT INTO microbiome_runs (public_id, input_sha256, metadata_sha256, state,
    plan_id, run_id, state_json, result_json, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(runId, "a".repeat(64), "b".repeat(64), state, planId, runId,
      JSON.stringify(stateJson ?? { workflow_type: "microbiome", run_id: runId, status: state,
        history_id: "history_fixture", steps: {}, artifacts: [], errors: [] }),
      JSON.stringify({ status: state, report: MARKERS.result }), now, now);
  if (withOwnership) {
    db.raw.prepare(`INSERT OR REPLACE INTO microbiome_run_ownership (run_id, owner, project_id, is_demo)
      VALUES (?, ?, ?, ?)`).run(runId, owner, null, isDemo);
  }
  return planId;
}

const runDetailPath = (runId) => `/api/ai/runs/${runId}`;
const statusPath = (runId) => `/api/ai/workflows/microbiome/status?run_id=${runId}`;

function runState(db, runId) {
  const row = db.raw.prepare("SELECT state_json FROM microbiome_runs WHERE public_id = ?").get(runId);
  return JSON.parse(row.state_json);
}

// --------------------------------------------------------------------- tests

test("anonymous run detail is denied with no artifact, plan, report or result data", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  seedLegacyRun(db, { owner: owner.owner });
  const body = await readDenied(await call(env, "GET", runDetailPath(RUN)), 401, "sign_in_required");
  assert.equal(body.access, "private");
});

test("verified owner receives the stored run DTO including artifact content", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  seedLegacyRun(db, { owner: owner.owner });
  const response = await call(env, "GET", runDetailPath(RUN), undefined, { cookie: owner.cookie });
  await assertStatus(response, 200);
  const body = await response.json();
  assert.equal(body.run_id, RUN);
  assert.equal(body.artifacts[0].content, MARKERS.artifact);
  assert.equal(body.validation.flags[0], MARKERS.validation);
});

test("cross-user run detail is 403 with no stored data", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedLegacyRun(db, { owner: owner.owner });
  await readDenied(await call(env, "GET", runDetailPath(RUN), undefined, { cookie: other.cookie }), 403, "no_access");
});

test("operator-token-only access cannot read a human-owned run", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  seedLegacyRun(db, { owner: owner.owner });
  const body = await readDenied(await call(env, "GET", runDetailPath(RUN), undefined,
    { "X-Agent-Token": OPERATOR_TOKEN }), 401, "sign_in_required");
  assert.equal(body.access, "private");
});

test("report, provenance, job report and recovery all disclose nothing on denial", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedLegacyRun(db, { owner: owner.owner });
  const paths = [
    `/api/ai/runs/${RUN}/report`, `/api/ai/runs/${RUN}/provenance`,
    `/api/ai/jobs/${RUN}/report`, `/api/ai/runs/${RUN}/recovery`
  ];
  for (const urlPath of paths) {
    await readDenied(await call(env, "GET", urlPath), 401, "sign_in_required");
    await readDenied(await call(env, "GET", urlPath, undefined, { cookie: other.cookie }), 403, "no_access");
  }
  // Authorized reads remain intact (no regression in the legitimate flow).
  const report = await call(env, "GET", paths[0], undefined, { cookie: owner.cookie });
  assert.equal(report.status, 200);
  assert.ok((await report.text()).includes(MARKERS.report));
});

test("unowned legacy run fails closed for a verified human and an operator", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  seedLegacyRun(db, { runId: UNOWNED_RUN, planId: OTHER_PLAN, withOwner: false });
  await readDenied(await call(env, "GET", runDetailPath(UNOWNED_RUN), undefined,
    { cookie: owner.cookie }), 403, "no_access");
  await readDenied(await call(env, "GET", runDetailPath(UNOWNED_RUN), undefined,
    { "X-Agent-Token": OPERATOR_TOKEN }), 403, "no_access");
});

test("operator-owned run requires a matching independently verified token", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  // Use the real derived owner of this test's token; no guessed value is used.
  const realOwner = await operatorOwner(OPERATOR_TOKEN);
  seedLegacyRun(db, { runId: OTHER_RUN, planId: OTHER_PLAN, owner: realOwner });
  const allowed = await call(env, "GET", runDetailPath(OTHER_RUN), undefined, { "X-Agent-Token": OPERATOR_TOKEN });
  await assertStatus(allowed, 200);
  const wrongEnv = { ...env, AI_AGENT_TOKEN: "another-operator-token" };
  await readDenied(await call(wrongEnv, "GET", runDetailPath(OTHER_RUN), undefined,
    { "X-Agent-Token": "another-operator-token" }), 403, "no_access");
});

test("explicit public demo requires the stored is_demo row, not just the id", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  seedMicrobiomeRun(db, { runId: PUBLIC_DEMO_RUN_ID, isDemo: 1 });
  const demo = await call(env, "GET", `/api/ai/runs/${PUBLIC_DEMO_RUN_ID}/recovery`);
  await assertStatus(demo, 200);
  assert.deepEqual(Object.keys(await demo.clone().json()).includes("artifacts"), true);

  const notDemo = makeDb();
  const notDemoEnv = makeEnv(notDemo);
  seedMicrobiomeRun(notDemo, { runId: PUBLIC_DEMO_RUN_ID, isDemo: 0 });
  await readDenied(await call(notDemoEnv, "GET", `/api/ai/runs/${PUBLIC_DEMO_RUN_ID}/recovery`),
    403, "no_access");
  const noRow = makeDb();
  const noRowEnv = makeEnv(noRow);
  seedMicrobiomeRun(noRow, { runId: PUBLIC_DEMO_RUN_ID, withOwnership: false });
  // Migration 0014 seeds the demo row; remove it to prove the literal id alone
  // grants nothing even on a database where the migration was applied.
  noRow.raw.prepare("DELETE FROM microbiome_run_ownership WHERE run_id = ?").run(PUBLIC_DEMO_RUN_ID);
  await readDenied(await call(noRowEnv, "GET", `/api/ai/runs/${PUBLIC_DEMO_RUN_ID}/recovery`),
    403, "no_access");
});

// A demo state that WOULD advance if the read-only gate were missing.
function demoAdvanceableState() {
  return {
    workflow_type: "microbiome", run_id: PUBLIC_DEMO_RUN_ID, status: "running",
    current_step: "report", steps: { report: { status: "succeeded" } },
    advance_op: "poll_current_job", artifacts: [], errors: [], poll_count: 0
  };
}

test("public demo is read-only: anonymous advance with approved:true is denied", async () => {
  const db = makeDb();
  const providerCalls = [];
  const env = makeEnv(db, randomBytes(32).toString("hex"), providerCalls);
  seedMicrobiomeRun(db, { runId: PUBLIC_DEMO_RUN_ID, isDemo: 1, state: "running",
    stateJson: demoAdvanceableState() });
  const before = runState(db, PUBLIC_DEMO_RUN_ID);
  const response = await call(env, "POST", "/api/ai/workflows/microbiome/advance",
    { run_id: PUBLIC_DEMO_RUN_ID, approved: true });
  const body = await readDenied(response, 403, "demo_read_only");
  assert.equal(body.target, PUBLIC_DEMO_RUN_ID);
  assert.deepEqual(db.raw.prepare("SELECT state_json FROM microbiome_runs WHERE public_id = ?")
    .get(PUBLIC_DEMO_RUN_ID).state_json, JSON.stringify(before),
    "denied demo advance must not touch a single byte of state_json");
  assert.deepEqual(providerCalls, [], "a denied demo mutation must make no provider call");
  // The allowlisted public READ behavior must remain intact.
  const readable = await call(env, "GET", `/api/ai/runs/${PUBLIC_DEMO_RUN_ID}/recovery`);
  await assertStatus(readable, 200);
});

test("public demo mutations by cross-user and operator callers are denied across all wrappers", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const other = await signUp(env, "other-demo-mutator");
  seedMicrobiomeRun(db, { runId: PUBLIC_DEMO_RUN_ID, isDemo: 1, state: "running",
    stateJson: demoAdvanceableState() });
  const before = runState(db, PUBLIC_DEMO_RUN_ID);
  const callers = [
    { label: "cross-user", headers: { cookie: other.cookie } },
    { label: "operator-only", headers: { "X-Agent-Token": OPERATOR_TOKEN } }
  ];
  const mutationPaths = [
    "/api/ai/workflows/microbiome/advance",
    "/api/ai/workflows/microbiome/retry",
    "/api/ai/workflows/microbiome/continue-stages",
    "/api/ai/workflows/microbiome/resume-stages",
    "/api/ai/workflows/microbiome/refresh-discovery"
  ];
  for (const path of mutationPaths) {
    for (const caller of callers) {
      const response = await call(env, "POST", path,
        { run_id: PUBLIC_DEMO_RUN_ID, approved: true }, caller.headers);
      const body = await readDenied(response, 403, "demo_read_only");
      assert.equal(body.target, PUBLIC_DEMO_RUN_ID);
      assert.deepEqual(runState(db, PUBLIC_DEMO_RUN_ID), before,
        `${caller.label} mutated the public demo via ${path}`);
    }
  }
});

test("missing run is 404 only after identity; malformed ids are 400", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  await readDenied(await call(env, "GET", runDetailPath(MISSING_RUN)), 401, "sign_in_required");
  const missing = await call(env, "GET", runDetailPath(MISSING_RUN), undefined, { cookie: owner.cookie });
  await assertStatus(missing, 404);
  assertNoDisclosure(await missing.text());
  for (const bad of ["not-a-job", encodeURIComponent("job_1111111111111111' OR '1'='1")]) {
    const badRes = await call(env, "GET", runDetailPath(bad), undefined, { cookie: owner.cookie });
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).code, "invalid_run_id");
  }
});

test("plan reads are owner-scoped and contain no plan steps on denial", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedLegacyRun(db, { owner: owner.owner });
  const path = `/api/ai/plans/${PLAN}`;
  await readDenied(await call(env, "GET", path), 401, "sign_in_required");
  await readDenied(await call(env, "GET", path, undefined, { cookie: other.cookie }), 403, "no_access");
  const allowed = await call(env, "GET", path, undefined, { cookie: owner.cookie });
  assert.equal(allowed.status, 200);
  assert.ok(JSON.stringify(await allowed.json()).includes("fixture legacy run"));
});

test("cross-user status is denied and cannot mutate state", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedMicrobiomeRun(db, { owner: owner.owner, state: "running", stateJson: {
    workflow_type: "microbiome", run_id: RUN, status: "running", current_step: "report",
    steps: { report: { status: "succeeded" } }, advance_op: "poll_current_job",
    artifacts: [], errors: [], poll_count: 0
  } });
  const before = runState(db, RUN);
  await readDenied(await call(env, "GET", statusPath(RUN), undefined, { cookie: other.cookie }), 403, "no_access");
  assert.deepEqual(runState(db, RUN), before, "denied status must not advance or mutate the run");
  const ownerStatus = await call(env, "GET", statusPath(RUN), undefined, { cookie: owner.cookie });
  await assertStatus(ownerStatus, 200);
  assert.deepEqual(runState(db, RUN), before, "status is read-only in production");
});

test("cross-user advance and retry require approval and cannot mutate state", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  const state = {
    workflow_type: "microbiome", run_id: RUN, status: "running", current_step: "report",
    steps: { report: { status: "succeeded" } }, advance_op: "poll_current_job",
    artifacts: [], errors: [], poll_count: 0
  };
  seedMicrobiomeRun(db, { owner: owner.owner, state: "running", stateJson: state });
  const before = runState(db, RUN);
  const advancePath = "/api/ai/workflows/microbiome/advance";
  await readDenied(await call(env, "POST", advancePath, { run_id: RUN, approved: true },
    { cookie: other.cookie }), 403, "no_access");
  await readDenied(await call(env, "POST", advancePath, { run_id: RUN },
    { cookie: owner.cookie }), 400, "approval_required");
  assert.deepEqual(runState(db, RUN), before);
  const retryPath = "/api/ai/workflows/microbiome/retry";
  await readDenied(await call(env, "POST", retryPath, { run_id: RUN, approved: true },
    { cookie: other.cookie }), 403, "no_access");
  await readDenied(await call(env, "POST", retryPath, { run_id: RUN, consent_granted: true },
    { cookie: owner.cookie }), 400, "approval_required");
  assert.deepEqual(runState(db, RUN), before);
});

test("owner advance mutates a durable checkpoint with explicit approval", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  seedMicrobiomeRun(db, { owner: owner.owner, state: "running", stateJson: {
    workflow_type: "microbiome", run_id: RUN, status: "running", current_step: "report",
    steps: { report: { status: "succeeded" } }, advance_op: "poll_current_job",
    artifacts: [], errors: [], poll_count: 0
  } });
  const response = await call(env, "POST", "/api/ai/workflows/microbiome/advance",
    { run_id: RUN, approved: true }, { cookie: owner.cookie });
  await assertStatus(response, 200);
  const body = await response.json();
  assert.equal(body.operation, "poll_current_job");
  const after = runState(db, RUN);
  assert.equal(after.advance_op, "finalize_result", "a real state transition must be persisted");
  const audit = db.raw.prepare("SELECT action, detail_json FROM audit_events WHERE target = ?").all(RUN);
  assert.ok(audit.some((row) => row.action === "ai_run_mutation_authorized"));
});

test("owner retry with explicit approval resumes a failed upload-only run", async () => {
  const db = makeDb();
  const providerCalls = [];
  const env = makeEnv(db, randomBytes(32).toString("hex"), providerCalls);
  const owner = await signUp(env, "owner");
  const descriptor = PUBLIC_DATASETS["moving-pictures-2026.10"];
  const inputSha = await hashInput(`${descriptor.expected_reads_sha256}:${descriptor.expected_barcodes_sha256}`);
  seedMicrobiomeRun(db, { owner: owner.owner, state: "failed", stateJson: {
    workflow_type: "microbiome", run_id: RUN, status: "failed", current_step: "import_reads",
    input_sha256: inputSha, metadata_sha256: descriptor.expected_metadata_sha256,
    input: { mode: "public", source: {
      urls: { reads: descriptor.reads_url, barcodes: descriptor.barcodes_url, metadata: descriptor.metadata_url },
      checksums: { reads_sha256: descriptor.expected_reads_sha256,
        barcodes_sha256: descriptor.expected_barcodes_sha256, metadata_sha256: descriptor.expected_metadata_sha256 }
    } },
    filenames: { reads: "sequences.fastq.gz", barcodes: "barcodes.fastq.gz", metadata: "sample-metadata.tsv" },
    steps: { import_reads: { status: "running", provider_job_id: null } },
    artifacts: [], errors: ["upload_failed: fixture upload failure"], poll_count: 0
  } });
  env.FETCH_IMPL = async (input, init = {}) => {
    const url = String(input);
    providerCalls.push(`${init.method ?? "GET"} ${url}`);
    if (url.includes("/api/histories?limit=100")) {
      return new Response(JSON.stringify([{ id: "history_retry", deleted: false }]), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/api/histories/history_retry/contents")) {
      const rows = [
        ["sequences.fastq.gz", descriptor.expected_reads_sha256],
        ["barcodes.fastq.gz", descriptor.expected_barcodes_sha256],
        ["sample-metadata.tsv", descriptor.expected_metadata_sha256]
      ].map(([name, sha], index) => ({ id: `dataset_${index}`, name, state: "ok", history_id: "history_retry", checksum: `sha256$${sha}` }));
      return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected retry provider call: ${url}`);
  };
  const response = await call(env, "POST", "/api/ai/workflows/microbiome/retry",
    { run_id: RUN, approved: true }, { cookie: owner.cookie });
  await assertStatus(response, 202);
  const body = await response.json();
  assert.equal(body.retried, true);
  assert.equal(body.recovery_path, "reuse_existing_upload");
  const after = runState(db, RUN);
  assert.equal(after.status, "running", "retry must persist a real state transition");
  assert.equal(after.retry_count, 1);
  assert.ok(providerCalls.every((entry) => !entry.startsWith("POST ")), "retry must not submit a job");
});

test("plan approval is owner-scoped and creates jobs only for the verified owner", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedLegacyRun(db, { owner: owner.owner, withReport: false });
  // Start with no queued jobs so the approval's created rows are unambiguous.
  db.raw.prepare("DELETE FROM jobs").run();
  const jobCount = () => db.raw.prepare("SELECT COUNT(*) AS n FROM jobs").get().n;
  const before = jobCount();
  const path = `/api/ai/plans/${PLAN}/approve`;
  await readDenied(await call(env, "POST", path, { approvals: [{ step_id: "step_1", approved: true }] }),
    401, "sign_in_required");
  await readDenied(await call(env, "POST", path, { approvals: [{ step_id: "step_1", approved: true }] },
    { cookie: other.cookie }), 403, "no_access");
  assert.equal(jobCount(), before, "a denied approval must create no jobs");
  const allowed = await call(env, "POST", path, { approvals: [{ step_id: "step_1", approved: true }] },
    { cookie: owner.cookie });
  await assertStatus(allowed, 200);
  assert.equal(jobCount(), before + 1);
});

test("session expiry, sign-out and unconfigured auth fail closed", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  seedLegacyRun(db, { owner: owner.owner });
  assert.equal((await call(env, "GET", runDetailPath(RUN), undefined, { cookie: owner.cookie })).status, 200);
  const signedOut = await call(env, "POST", "/api/auth/sign-out", {}, { cookie: owner.cookie, origin: BASE });
  assert.ok(signedOut.status < 400, `sign-out failed: ${signedOut.status}`);
  const clearedCookie = signedOut.headers.get("set-cookie")?.split(";")[0] ?? "";
  await readDenied(await call(env, "GET", runDetailPath(RUN), undefined, { cookie: clearedCookie }),
    401, "sign_in_required");
  const unconfigured = { ...env, AUTH_ENABLED: "false" };
  const response = await call(unconfigured, "GET", runDetailPath(RUN), undefined, { cookie: clearedCookie });
  // A cleared cookie is anonymous even when auth is unconfigured; a still-valid
  // cookie on an unconfigured deployment must be 503 with no data.
  assert.ok(response.status === 401 || response.status === 503);
  assertNoDisclosure(await response.text());
  const stillSignedIn = await signUp(env, "second");
  const unconfigured503 = await call({ ...env, AUTH_ENABLED: "false" }, "GET", runDetailPath(RUN), undefined,
    { cookie: stillSignedIn.cookie });
  assert.equal(unconfigured503.status, 503);
  assertNoDisclosure(await unconfigured503.text());
});

test("a genuinely expired Better Auth session is 401 with no disclosure or state change", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "expiring");
  seedLegacyRun(db, { owner: owner.owner });
  const before = db.raw.prepare("SELECT content FROM artifacts WHERE run_id = ?").all(RUN);
  assert.equal(before.length, 1);
  // Expire the REAL server-side session row, not just the browser cookie.
  // Better Auth cookie value is `<session.token>.<HMAC signature>`.
  const token = owner.cookie.slice(owner.cookie.indexOf("=") + 1).split(".")[0];
  const updated = db.raw.prepare("UPDATE session SET expiresAt = ? WHERE token = ?")
    .run("2000-01-01T00:00:00.000Z", token);
  assert.equal(Number(updated.changes), 1, "fixture must expire a genuine session row");
  await readDenied(await call(env, "GET", runDetailPath(RUN), undefined,
    { cookie: owner.cookie }), 401, "sign_in_required");
  const after = db.raw.prepare("SELECT content FROM artifacts WHERE run_id = ?").all(RUN);
  assert.deepEqual(after, before, "an expired session must not touch stored run state");
});

test("database/auth unavailability is 503 and never discloses data", async () => {
  const db = makeDb();
  const env = makeEnv(db);
  const owner = await signUp(env, "owner");
  seedLegacyRun(db, { owner: owner.owner });
  const noDb = { ...env, AI_DB: null, BLAST_DB: null };
  for (const urlPath of [runDetailPath(RUN), `/api/ai/plans/${PLAN}`]) {
    const response = await call(noDb, "GET", urlPath, undefined, { cookie: owner.cookie });
    assert.equal(response.status, 503);
    const body = JSON.parse(await response.text());
    assert.ok([body.code, body.error].some((value) => /unavailable|unconfigured/i.test(String(value))));
    assertNoDisclosure(await (await call(noDb, "GET", urlPath, undefined, { cookie: owner.cookie })).text());
  }
});

// ---------------------------------------------------------- migration order

test("migrations apply in Wrangler lexicographic order and the duplicate 0014 is idempotent", () => {
  const raw = new DatabaseSync(":memory:");
  const names = MIGRATIONS.slice();
  assert.equal(names.filter((name) => name.startsWith("0014_")).length, 2);
  // Wrangler's default migrations dir: lexicographic filename sort, applied
  // once per full filename in d1_migrations (not per numeric prefix).
  assert.deepEqual(names, names.slice().sort());
  for (const name of names) raw.exec(readFileSync(path.join(ROOT, "migrations", name), "utf8"));
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  for (const table of ["microbiome_run_ownership", "user", "session", "artifact_upload_ledger"]) {
    assert.ok(tables.includes(table), `migration table ${table} must exist`);
  }
  const demo = raw.prepare("SELECT is_demo FROM microbiome_run_ownership WHERE run_id = ?").get(PUBLIC_DEMO_RUN_ID);
  assert.equal(Number(demo.is_demo), 1);

  // Existing local DB state: d1_migrations records full filenames. Reapplying
  // the two duplicate-number migrations (the smallest compatible state) is a
  // no-op because both use IF NOT EXISTS / INSERT OR IGNORE.
  raw.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id TEXT PRIMARY KEY, name TEXT, applied_at TEXT)");
  for (const name of names) {
    raw.prepare("INSERT OR IGNORE INTO d1_migrations (id, name, applied_at) VALUES (?, ?, ?)")
      .run(randomBytes(8).toString("hex"), name, "2026-11-29T00:00:00.000Z");
  }
  for (const name of names.filter((entry) => entry.startsWith("0014_")).sort()) {
    raw.exec(readFileSync(path.join(ROOT, "migrations", name), "utf8"));
  }
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM microbiome_run_ownership WHERE run_id = ?")
    .get(PUBLIC_DEMO_RUN_ID).n, 1);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM d1_migrations").get().n, names.length);
});
