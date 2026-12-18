// M7.16B owner gate for microbiome results, artifacts and recovery evidence.
// Offline only: real in-memory SQLite with ALL migrations applied, real Better
// Auth sessions signed in-process, and every request through the real Worker
// router (createFetch). No provider call, no R2, no remote D1.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createFetch, handlers } from "../worker.js";
import { createAuth } from "../functions/api/auth/config.js";
import { hashInput } from "../functions/api/ai/_lib.js";
import { PUBLIC_DEMO_RUN_ID } from "../functions/api/ai/workflows/microbiome/ownership.js";
import { issueTestMicrobiomeConsent } from "./helpers/microbiome-consent.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://m7-16b-ownership.test";
const operatorFetch = createFetch(handlers);

const RUN = "job_1111111111111111";
const OTHER_DEMO_RUN = "job_2222222222222222";
const UNKNOWN_RUN = "job_3333333333333333";
const EVIDENCE_MARKER = "fixture-only stored recovery evidence";

// Eight genuine export names with short, honest fixture contents. These are
// test markers, not scientific claims and not copied from any live run.
const EXPORTS = [
  { name: "feature-table.tsv", content: "FIXTURE feature table content" },
  { name: "rep-seqs.fasta", content: "FIXTURE rep seqs content" },
  { name: "taxonomy.tsv", content: "FIXTURE taxonomy content" },
  { name: "alpha-diversity.tsv", content: "FIXTURE alpha diversity content" },
  { name: "distance-matrix.tsv", content: "FIXTURE distance matrix content" },
  { name: "pcoa-coordinates.tsv", content: "FIXTURE pcoa coordinates content" },
  { name: "report.txt", content: "FIXTURE report content" },
  { name: "manifest.json", content: "FIXTURE manifest content" }
];
const EXPORT_NAMES = EXPORTS.map((entry) => entry.name);
const EXPORT_CONTENTS = EXPORTS.map((entry) => entry.content);

// Minimal valid /run payload: real fixture text, all parsing local. A dedupe
// hit returns before discovery/upload, so no provider call is possible.
const FIXTURE_DIR = path.join(ROOT, "tests", "fixtures", "m7_14_microbiome");
const DEDUPE_PAYLOAD = {
  reads_text: readFileSync(path.join(FIXTURE_DIR, "sequences.fastq"), "utf8"),
  barcodes_text: readFileSync(path.join(FIXTURE_DIR, "barcodes.fastq"), "utf8"),
  metadata_text: readFileSync(path.join(FIXTURE_DIR, "sample-metadata.tsv"), "utf8"),
  reads_filename: "sequences.fastq",
  barcodes_filename: "barcodes.fastq",
  metadata_filename: "sample-metadata.tsv",
  objective: "dedupe ownership fixture",
  // D1: strict per-request approval + dataset-bound consent are required.
  approval: true,
  consent_granted: true
};
const DEDUPE_HASHES = {
  inputSha: await hashInput(DEDUPE_PAYLOAD.reads_text + "\n" + DEDUPE_PAYLOAD.barcodes_text),
  metadataSha: await hashInput(DEDUPE_PAYLOAD.metadata_text)
};

function makeDb() {
  const raw = new DatabaseSync(":memory:");
  for (const file of readdirSync(path.join(ROOT, "migrations")).sort()) {
    raw.exec(readFileSync(path.join(ROOT, "migrations", file), "utf8"));
  }
  // D1: configure a finite galaxy jobs budget so governor.reserve can succeed
  // offline (unknown budget would otherwise fail closed). No provider is called.
  raw.prepare("INSERT OR IGNORE INTO provider_governor_state (singleton, state_json, updated_at) VALUES ('singleton', ?, ?)").run(
    JSON.stringify({
      version: 1,
      totals: { galaxy: { jobs: 1000, bytes: 1000000000 } },
      used: {}, usedByCategory: {}, reserved: {}, reservations: {}, emergency: {}, usage: {}, alerts: []
    }),
    "2026-11-26T12:00:00.000Z"
  );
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

function makeEnv(db, secret, providerCalls = []) {
  return {
    BLAST_DB: db.raw, // Better Auth adapter
    AI_DB: db,        // handler D1 facade
    BETTER_AUTH_SECRET: secret,
    AUTH_ENABLED: "true",
    AI_AGENT_TOKEN: "m7-16b-operator-token",
    AI_EXECUTION_MODE: "mock",
    GALAXY_ENABLED: "true",
    GALAXY_BASE_URL: "https://m7-16b-galaxy.invalid",
    GALAXY_API_KEY: "MOCK-KEY-NOT-A-REAL-SECRET",
    // No call may leave this process. A guard failure before this stub is the
    // assertion: any provider call is an unexpected egress.
    FETCH_IMPL: async (input) => {
      providerCalls.push(String(input));
      throw new Error(`unexpected provider call in ownership tests: ${String(input)}`);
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
  assert.equal(response.status, 200, await response.text());
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
  assert.ok(session?.user?.id, "fixture must produce a verified user id");
  return { cookie, userId: String(session.user.id), owner: `usr_${session.user.id}` };
}

function resultBody(runId) {
  return {
    workflow_type: "microbiome", run_id: runId, status: "succeeded",
    asv: { available: true, feature_count: 2 },
    composition: { samples: [{ sample_id: "sampleA", taxa: [] }] },
    report: EVIDENCE_MARKER,
    exports: EXPORTS.map((entry) => ({ ...entry, checksum: "a".repeat(64) }))
  };
}

function seedRun(db, { runId, owner = null, isDemo = 0, withOwnership = true,
  state = "succeeded", result = resultBody(runId),
  inputSha = "a".repeat(64), metadataSha = "b".repeat(64) } = {}) {
  const now = "2026-11-28T00:00:00.000Z";
  const planId = `plan_${runId.slice(4)}`;
  db.raw.prepare(`INSERT INTO plans (public_id, request_id, version, plan_json, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(planId, `req_${runId.slice(4)}`, 1,
    JSON.stringify({ workflow_type: "microbiome", goal: "fixture-only run",
      input: { sample_ids: ["sampleA"], sample_count: 1, metadata_text: "sample-id\tsampleA\n" },
      params: {}, steps: [{ id: "report", order: 11, tool_id: "microbiome.report" }] }), now);
  db.raw.prepare(`INSERT INTO jobs (public_id, plan_id, step_id, status, tool_id, params_json,
    inputs_json, consent_json, backend, agent_id, attempts, timeout_s, execution_mode,
    created_at, started_at, finished_at, result_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(runId, planId, "report", state, "microbiome.report", "{}", "{}", "{}", "galaxy",
      "microbiome-worker", 1, 120, "mock", now, now, now,
      JSON.stringify({ status: state, report: EVIDENCE_MARKER }));
  db.raw.prepare(`INSERT INTO microbiome_runs (public_id, input_sha256, metadata_sha256, state,
    plan_id, run_id, state_json, result_json, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(runId, inputSha, metadataSha, state,
    planId, runId, JSON.stringify({ workflow_type: "microbiome", history_id: "history1234567890" }),
    result === null ? null : JSON.stringify(result), now, now);
  if (withOwnership) {
    db.raw.prepare(`INSERT OR REPLACE INTO microbiome_run_ownership
      (run_id, owner, project_id, is_demo) VALUES (?, ?, ?, ?)`)
      .run(runId, owner, null, isDemo);
  }
  return planId;
}

function request(method, urlPath, body, headers = {}) {
  const init = { method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`${BASE}${urlPath}`, init);
}

async function call(env, method, urlPath, body, headers) {
  return operatorFetch(request(method, urlPath, body, headers), env, {});
}

const resultPath = (runId) => `/api/ai/workflows/microbiome/result?run_id=${runId}`;
const recoveryPath = (runId) => `/api/ai/runs/${runId}/recovery`;
const artifactPath = (runId) => `/api/ai/workflows/microbiome/artifact?run_id=${runId}&dataset_id=11111111111111111111111111111111`;

function assertNoResultData(text) {
  for (const value of [...EXPORT_NAMES, ...EXPORT_CONTENTS, EVIDENCE_MARKER,
    '"asv"', '"exports"', '"report"']) {
    assert.equal(text.includes(value), false, `denied response leaked ${value}`);
  }
}

async function readDenied(response, status, code) {
  assert.equal(response.status, status);
  const text = await response.text();
  const body = JSON.parse(text);
  assert.equal(body.code, code);
  assertNoResultData(text);
  return body;
}

async function assertAllExports(body, expectedAccess) {
  const names = (body.exports ?? []).map((entry) => entry.name);
  assert.deepEqual(names, EXPORT_NAMES, "all eight genuine export names must be present");
  for (const entry of EXPORTS) {
    assert.ok(names.includes(entry.name), `missing export ${entry.name}`);
    assert.equal((body.exports ?? []).find((item) => item.name === entry.name)?.content, entry.content);
  }
  if (expectedAccess === "public_demo") assert.equal(body.access, "public_demo");
  else assert.notEqual(body.access, "public_demo");
}

// ---------------------------------------------------------------------------

test("anonymous private result is 401 sign_in_required with no result or export content", async () => {
  const db = makeDb();
  const providerCalls = [];
  const env = makeEnv(db, randomBytes(32).toString("hex"), providerCalls);
  const owner = await signUp(env, "owner");
  seedRun(db, { runId: RUN, owner: owner.owner });
  const body = await readDenied(await call(env, "GET", resultPath(RUN)), 401, "sign_in_required");
  assert.equal(body.access, "private");
  assert.match(body.error, /verified human session/);
  assert.deepEqual(providerCalls, []);
});

test("verified owner receives the stored result with all eight exports", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const owner = await signUp(env, "owner");
  seedRun(db, { runId: RUN, owner: owner.owner });
  const response = await call(env, "GET", resultPath(RUN), undefined, { cookie: owner.cookie });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.workflow_type, "microbiome");
  assert.equal(body.status, "succeeded");
  assert.equal(body.asv.available, true);
  await assertAllExports(body, "private");
  assert.equal(parseInt(db.raw.prepare("SELECT is_demo FROM microbiome_run_ownership WHERE run_id = ?").get(RUN).is_demo, 10), 0);
});

test("a different verified user is 403 no_access with no result or export content", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedRun(db, { runId: RUN, owner: owner.owner });
  await readDenied(await call(env, "GET", resultPath(RUN), undefined,
    { cookie: other.cookie }), 403, "no_access");
});

test("an operator token cannot substitute for a human session", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const owner = await signUp(env, "owner");
  seedRun(db, { runId: RUN, owner: owner.owner });
  const body = await readDenied(await call(env, "GET", resultPath(RUN), undefined,
    { "X-Agent-Token": "m7-16b-operator-token" }), 401, "sign_in_required");
  assert.equal(body.access, "private");
});

test("public demo allowlist: only the seeded demo run is publicly readable", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  seedRun(db, { runId: PUBLIC_DEMO_RUN_ID, isDemo: 1 });
  seedRun(db, { runId: OTHER_DEMO_RUN, isDemo: 1 });
  const demo = await call(env, "GET", resultPath(PUBLIC_DEMO_RUN_ID));
  assert.equal(demo.status, 200);
  await assertAllExports(await demo.json(), "public_demo");

  await readDenied(await call(env, "GET", resultPath(OTHER_DEMO_RUN)), 403, "no_access");

  // The literal demo id alone grants nothing: its stored row must be approved.
  const unownedDemo = makeDb();
  const unownedEnv = makeEnv(unownedDemo, randomBytes(32).toString("hex"));
  seedRun(unownedDemo, { runId: PUBLIC_DEMO_RUN_ID, isDemo: 0 });
  await readDenied(await call(unownedEnv, "GET", resultPath(PUBLIC_DEMO_RUN_ID)), 403, "no_access");
});

test("all eight export contents are absent for anonymous, other-user and operator requests", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedRun(db, { runId: RUN, owner: owner.owner });
  await readDenied(await call(env, "GET", resultPath(RUN)), 401, "sign_in_required");
  await readDenied(await call(env, "GET", resultPath(RUN), undefined,
    { "X-Agent-Token": "m7-16b-operator-token" }), 401, "sign_in_required");
  await readDenied(await call(env, "GET", resultPath(RUN), undefined,
    { cookie: other.cookie }), 403, "no_access");
  // A run with no ownership row fails closed even for a verified session.
  seedRun(db, { runId: OTHER_DEMO_RUN, withOwnership: false });
  await readDenied(await call(env, "GET", resultPath(OTHER_DEMO_RUN), undefined,
    { cookie: owner.cookie }), 403, "no_access");
});

test("recovery evidence is guarded identically for microbiome runs", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedRun(db, { runId: RUN, owner: owner.owner });

  await readDenied(await call(env, "GET", recoveryPath(RUN)), 401, "sign_in_required");
  await readDenied(await call(env, "GET", recoveryPath(RUN), undefined,
    { cookie: other.cookie }), 403, "no_access");
  const response = await call(env, "GET", recoveryPath(RUN), undefined, { cookie: owner.cookie });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.workflow_type, "microbiome");
  assert.equal(body.evidence_only, true);
  assert.equal(body.microbiome.original_execution_state.run_status, "succeeded");
  assert.equal(body.microbiome.report, EVIDENCE_MARKER);
});

test("unknown and malformed run ids are 404 and 400 respectively", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const owner = await signUp(env, "owner");
  seedRun(db, { runId: RUN, owner: owner.owner });
  // Authorized reference to a run with no stored result row: the original 404
  // is preserved because the guard matches the ownership row first.
  db.raw.prepare(`INSERT INTO microbiome_run_ownership (run_id, owner, project_id, is_demo)
    VALUES (?, ?, ?, ?)`).run(UNKNOWN_RUN, owner.owner, null, 0);
  assert.equal((await call(env, "GET", resultPath(UNKNOWN_RUN), undefined,
    { cookie: owner.cookie })).status, 404);
  for (const badId of ["not-a-job-id", encodeURIComponent("job_1111111111111111' OR '1'='1"),
    encodeURIComponent("job_a8817e35d7534d98/../secret")]) {
    const response = await call(env, "GET", resultPath(badId), undefined, { cookie: owner.cookie });
    assert.equal(response.status, 400, `${badId} must be rejected as malformed`);
    assert.equal((await response.json()).code, "invalid_run_id");
  }
});

test("artifact downloads reject anonymous and cross-user callers before any provider call", async () => {
  const db = makeDb();
  const providerCalls = [];
  const env = makeEnv(db, randomBytes(32).toString("hex"), providerCalls);
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedRun(db, { runId: RUN, owner: owner.owner });
  await readDenied(await call(env, "GET", artifactPath(RUN)), 401, "sign_in_required");
  await readDenied(await call(env, "GET", artifactPath(RUN), undefined,
    { cookie: other.cookie }), 403, "no_access");
  assert.deepEqual(providerCalls, [], "no dataset body may be fetched for a denied caller");
});

test("session changes and unconfigured auth fail closed", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const owner = await signUp(env, "owner");
  seedRun(db, { runId: RUN, owner: owner.owner });
  assert.equal((await call(env, "GET", resultPath(RUN), undefined,
    { cookie: owner.cookie })).status, 200);

  const signedOut = await call(env, "POST", "/api/auth/sign-out", {},
    { cookie: owner.cookie, origin: BASE });
  assert.ok(signedOut.status < 400, `sign-out failed: ${signedOut.status}`);
  const clearedCookie = signedOut.headers.get("set-cookie")?.split(";")[0] ?? "";
  await readDenied(await call(env, "GET", resultPath(RUN), undefined,
    { cookie: clearedCookie }), 401, "sign_in_required");

  const secondUser = await signUp(env, "second");
  await readDenied(await call(env, "GET", resultPath(RUN), undefined,
    { cookie: secondUser.cookie }), 403, "no_access");

  const unconfigured = { ...env, AUTH_ENABLED: "false" };
  const response = await call(unconfigured, "GET", resultPath(RUN), undefined,
    { cookie: secondUser.cookie });
  assert.equal(response.status, 503);
  assertNoResultData(await response.text());
});


// Issue a real server-side microbiome consent token for `owner` on `payload`.
async function consentFor(db, env, payload, owner) {
  const { consent_granted, consent_id, ...rest } = payload;
  const issued = await issueTestMicrobiomeConsent(db, rest, env, owner);
  return { ...rest, consent_id: issued.id };
}

// ---------------------------------------------------------------- dedupe /run

test("public microbiome Run cannot disclose a private dedupe result anonymously or cross-user", async () => {
  const db = makeDb();
  const providerCalls = [];
  const env = makeEnv(db, randomBytes(32).toString("hex"), providerCalls);
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedRun(db, { runId: RUN, owner: owner.owner, state: "succeeded", ...DEDUPE_HASHES });
  const path = "/api/ai/workflows/microbiome/run";
  await readDenied(await call(env, "POST", path, DEDUPE_PAYLOAD), 403, "consent_required");
  await readDenied(await call(env, "POST", path, await consentFor(db, env, DEDUPE_PAYLOAD, other.owner),
    { cookie: other.cookie }), 403, "no_access");
  assert.deepEqual(providerCalls, [], "a dedupe hit must never submit to the provider");
});

test("dedupe POST returns the stored result only to its verified owner", async () => {
  const db = makeDb();
  const providerCalls = [];
  const env = makeEnv(db, randomBytes(32).toString("hex"), providerCalls);
  const owner = await signUp(env, "owner");
  seedRun(db, { runId: RUN, owner: owner.owner, state: "succeeded", ...DEDUPE_HASHES });
  const response = await call(env, "POST", "/api/ai/workflows/microbiome/run",
    await consentFor(db, env, DEDUPE_PAYLOAD, owner.owner), { cookie: owner.cookie });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.deduped, true);
  assert.equal(body.run_id, RUN);
  assert.equal(body.status, "succeeded");
  await assertAllExports(body, "private");
  assert.deepEqual(providerCalls, []);
});

test("public demo read-side remains anonymous; public /run still requires exact single-use consent", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  seedRun(db, { runId: PUBLIC_DEMO_RUN_ID, isDemo: 1, state: "succeeded", ...DEDUPE_HASHES });
  // Anonymous execution is supported, but approval alone is not consent.
  const anon = await call(env, "POST", "/api/ai/workflows/microbiome/run", DEDUPE_PAYLOAD);
  await readDenied(anon, 403, "consent_required");
  // The public demo is preserved on the READ side (no verified human required).
  const read = await call(env, "GET",
    `/api/ai/workflows/microbiome/result?run_id=${encodeURIComponent(PUBLIC_DEMO_RUN_ID)}`);
  assert.equal(read.status, 200);
  assert.equal((await read.json()).access, "public_demo");
});

test("running dedupe hit is guarded before any run id or urls are returned", async () => {
  const db = makeDb();
  const providerCalls = [];
  const env = makeEnv(db, randomBytes(32).toString("hex"), providerCalls);
  const owner = await signUp(env, "owner");
  const other = await signUp(env, "other");
  seedRun(db, { runId: RUN, owner: owner.owner, state: "running", result: null, ...DEDUPE_HASHES });
  const path = "/api/ai/workflows/microbiome/run";
  await readDenied(await call(env, "POST", path, DEDUPE_PAYLOAD), 403, "consent_required");
  const crossUser = await call(env, "POST", path, await consentFor(db, env, DEDUPE_PAYLOAD, other.owner), { cookie: other.cookie });
  assert.equal(crossUser.status, 403);
  assertNoResultData(await crossUser.text());

  const allowed = await call(env, "POST", path, await consentFor(db, env, DEDUPE_PAYLOAD, owner.owner), { cookie: owner.cookie });
  assert.equal(allowed.status, 202);
  const body = await allowed.json();
  assert.equal(body.deduped, true);
  assert.equal(body.run_id, RUN);
  assert.equal(body.result, undefined);
  assert.deepEqual(providerCalls, []);
});
