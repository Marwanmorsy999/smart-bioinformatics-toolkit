// M7.21.3 — owner-scoped BLAST lifecycle + dataset-ownership data minimization.
//
// All identities are real Better Auth sessions (in-memory SQLite with every
// migration applied) or the independently derived operator token. All app D1
// traffic goes through a labelled recording fake. Every outbound attempt is
// recorded and either throws M7213_OUTBOUND_FETCH_FORBIDDEN or is answered by
// an explicitly labelled M7213_OFFLINE_NCBI_STUB. No NCBI/provider request is
// ever made and no credential or real sequence is printed.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { createFetch } from "../worker.js";
import { createAuth } from "../functions/api/auth/config.js";
import { operatorOwner } from "../functions/api/auth/_lib.js";
import { authorizeRunAccess } from "../functions/api/ai/run_ownership.js";
import { SQL, SQL_META } from "../functions/api/ai/_lib.js";
import { PROVIDER_SQL, verifyOwnedDataset } from "../functions/api/providers/_lib.js";
import { authorizeGalaxyArtifact } from "../functions/api/providers/galaxy-artifacts/_lib.js";
import {
  BLAST_API_URL,
  ALLOWED_DATABASE,
  ALLOWED_PROGRAM,
  hashInput,
  issueBlastConsent,
  SQL as BLAST_SQL
} from "../functions/api/blast/_lib.js";
import { handleSubmit } from "../functions/api/blast/submit.js";
import { handleStatus } from "../functions/api/blast/status/[rid].js";
import { handleResults } from "../functions/api/blast/results/[rid].js";
import { authorizeBlastRequest } from "../functions/api/blast/ownership.js";

const M7213_ORIGIN = "https://m7213-security.test";
const M7213_OPERATOR_TOKEN = "m7213-operator-token-never-a-human";
const M7213_WRONG_OPERATOR_TOKEN = "m7213-other-operator-token";
const M7213_SENTINEL = Object.freeze({
  result: "M7213_PRIVATE_RESULT_SENTINEL",
  fasta: "M7213_PRIVATE_FASTA_SENTINEL",
  storage: "M7213_PRIVATE_STORAGE_SENTINEL"
});
const M7213_RID_A = "M7213RIDA000001";
const M7213_RID_B = "M7213RIDB000001";
const M7213_RID_OP = "M7213RIDOP00001";
const M7213_RID_OP2 = "M7213RIDOP00002";
const M7213_RID_GUESS = "M7213RIDGUESS01";
const M7213_DS_A = `ds_${"a".repeat(16)}`;
const M7213_JOB_A = `job_${"a".repeat(16)}`;
const M7213_SHA = "a".repeat(64);

// A FASTA fixture that is synthetic, labelled and never sent anywhere.
const M7213_FASTA_A = `>M7213 synthetic only ${M7213_SENTINEL.fasta}\nACGTACGTACGT\n`;
const M7213_FASTA_B = ">M7213 synthetic only B\nTTGGCCAATTGGCCAATT\n";
const M7213_FASTA_C = ">M7213 synthetic only C\nAACCAACCAACCAACCAA\n";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// --------------------------------------------------------- recording D1 fake

const M7213_META = {
  ...SQL_META,
  // BLAST metadata-first gates and lifecycle statements.
  [BLAST_SQL.selectOwnershipByRid]: { op: "select", table: "blast_requests", where: ["rid"], columns: ["rid", "owner"] },
  [BLAST_SQL.selectByRid]: { op: "select", table: "blast_requests", where: ["rid"] },
  [BLAST_SQL.selectRecent]: { op: "select", table: "blast_requests", where: [], columns: ["rid", "status", "created_at"], orderBy: "created_at", desc: true, limit: true },
  [BLAST_SQL.selectRecentForOwner]: { op: "select", table: "blast_requests", where: ["owner"], columns: ["rid", "status", "created_at"], orderBy: "created_at", desc: true, limit: true },
  [BLAST_SQL.insert]: { op: "upsert", table: "blast_requests", columns: ["rid", "status", "created_at", "last_checked_at", "input_hash", "result_tsv", "owner"] },
  [BLAST_SQL.updateStatus]: { op: "update", table: "blast_requests", where: ["rid"], assignments: { status: 0, last_checked_at: 1 } },
  [BLAST_SQL.cacheResults]: { op: "blastCache", table: "blast_requests", where: ["rid"] },
  [BLAST_SQL.selectConsentByToken]: { op: "select", table: "blast_consents", where: ["token"] },
  [BLAST_SQL.insertConsent]: { op: "insert", table: "blast_consents", columns: ["token", "input_hash", "database", "program", "granted", "expires_at", "created_at", "used_at", "owner"] },
  [BLAST_SQL.claimConsent]: { op: "blastClaim", table: "blast_consents" },
  [BLAST_SQL.insertBlastAudit]: { op: "insert", table: "audit_events", columns: ["public_id", "actor", "action", "target", "detail_json", "timestamp"] },
  [BLAST_SQL.updateBlastAudit]: { op: "update", table: "audit_events", where: ["public_id"], assignments: { detail_json: 0 } },
  [BLAST_SQL.selectBlastRetrieval]: { op: "select", table: "audit_events", where: ["action", "target"], columns: ["public_id", "detail_json", "timestamp"], orderBy: "timestamp", limit: 1 },
  [BLAST_SQL.reserveSubmitSlot]: { op: "slotReserve", table: "blast_submit_throttle" },
  [BLAST_SQL.selectSubmitSlot]: { op: "slotSelect", table: "blast_submit_throttle" },
  [BLAST_SQL.releaseSubmitSlot]: { op: "slotRelease", table: "blast_submit_throttle" },
  [PROVIDER_SQL.getDatasetByPublicId]: { op: "select", table: "datasets", where: ["public_id"] },
  [PROVIDER_SQL.getProjectByPublicId]: { op: "select", table: "projects", where: ["public_id"] },
  [PROVIDER_SQL.getConsentRecord]: { op: "select", table: "provider_consents", where: ["public_id"] }
};

/** Labelled D1 fake: records every {sql, values}; has an explicit fault mode. */
function createM7213D1(initialTables = {}) {
  const state = { tables: {}, calls: [], throttle: { next_allowed_at: 0, reservation_id: null } };
  for (const [table, rows] of Object.entries(initialTables)) {
    state.tables[table] = rows.map((row) => ({ ...row }));
  }
  const ensure = (table) => (state.tables[table] ??= []);
  const matches = (row, columns, values) => columns.every((column, index) => row[column] === values[index]);
  const db = {
    __fault: false,
    prepare(sql) {
      if (db.__fault) throw new Error("M7213_D1_FAULT");
      const meta = M7213_META[sql];
      if (!meta) throw new Error(`M7213 unexpected SQL: ${sql}`);
      const statement = {
        sql, values: [],
        bind(...values) { statement.values = values; return statement; },
        async run() {
          state.calls.push({ sql, kind: "run", values: [...statement.values] });
          if (sql === BLAST_SQL.releaseSubmitSlot) {
            const [reservationId] = statement.values;
            const matches = state.throttle.reservation_id === reservationId;
            if (matches) {
              state.throttle.next_allowed_at = 0;
              state.throttle.reservation_id = null;
            }
            return { success: true, meta: { changes: matches ? 1 : 0 } };
          }
          const rows = ensure(meta.table);
          if (meta.op === "insert" || meta.op === "upsert") {
            const row = {};
            meta.columns.forEach((column, index) => { row[column] = statement.values[index] ?? null; });
            const key = meta.op === "upsert" ? "rid" : (meta.columns.includes("token") ? "token" : "public_id");
            const index = rows.findIndex((existing) => existing[key] === row[key]);
            // Mirror the real upsert: ownership is immutable once written.
            if (index >= 0) rows[index] = meta.op === "upsert" ? { ...row, owner: rows[index].owner ?? null } : row;
            else rows.push(row);
            return { success: true, meta: { changes: 1 } };
          }
          if (meta.op === "update") {
            const whereValues = statement.values.slice(-meta.where.length);
            let changes = 0;
            for (const row of rows.filter((item) => matches(item, meta.where, whereValues))) {
              for (const [column, index] of Object.entries(meta.assignments)) row[column] = statement.values[index];
              changes += 1;
            }
            return { success: true, meta: { changes } };
          }
          if (meta.op === "blastCache") {
            const [resultTsv, rid] = statement.values;
            const row = rows.find((item) => item.rid === rid);
            if (row) { row.result_tsv = resultTsv; row.status = "complete"; }
            return { success: true, meta: { changes: row ? 1 : 0 } };
          }
          if (meta.op === "blastClaim") {
            // [used_at, now_iso, token, input_hash, database, program, owner]
            const [usedAt, nowIso, token, inputHash, database, program, owner] = statement.values;
            const row = rows.find((item) => (
              item.token === token && !item.used_at && item.granted === 1
              && item.input_hash === inputHash && item.database === database && item.program === program
              && (item.owner ?? null) === (owner ?? null)
              && Date.parse(item.expires_at) > Date.parse(nowIso)
            ));
            if (row) row.used_at = usedAt;
            return { success: true, meta: { changes: row ? 1 : 0 } };
          }
          throw new Error(`M7213 unexpected run SQL: ${sql}`);
        },
        async all() {
          state.calls.push({ sql, kind: "all", values: [...statement.values] });
          if (sql === BLAST_SQL.reserveSubmitSlot) {
            const [nextAllowedAt, reservationId, now] = statement.values;
            if (state.throttle.next_allowed_at <= now) {
              state.throttle.next_allowed_at = nextAllowedAt;
              state.throttle.reservation_id = reservationId;
              return { success: true, results: [{ next_allowed_at: nextAllowedAt }] };
            }
            return { success: true, results: [] };
          }
          if (sql === BLAST_SQL.selectSubmitSlot) {
            return { success: true, results: [{ ...state.throttle }] };
          }
          if (meta.op !== "select") throw new Error(`M7213 unexpected all SQL: ${sql}`);
          let rows = ensure(meta.table).filter((row) => matches(row, meta.where, statement.values));
          if (meta.orderBy) {
            rows = [...rows].sort((left, right) => {
              const order = String(left[meta.orderBy]).localeCompare(String(right[meta.orderBy]));
              return meta.desc ? -order : order;
            });
          }
          const limit = meta.limit === true ? statement.values[statement.values.length - 1] : meta.limit;
          if (Number.isFinite(Number(limit))) rows = rows.slice(0, Number(limit));
          const projected = meta.columns
            ? rows.map((row) => Object.fromEntries(meta.columns.map((column) => [column, row[column] ?? null])))
            : rows.map((row) => ({ ...row }));
          return { success: true, results: projected };
        }
      };
      return statement;
    }
  };
  return { db, state };
}

// --------------------------------------------------- recording outbound fakes

function m7213OutboundRecorder(responder = null) {
  const records = [];
  const fetchImpl = async (...args) => {
    records.push(args);
    if (responder) return responder(...args);
    throw new Error("M7213_OUTBOUND_FETCH_FORBIDDEN");
  };
  return { records, fetchImpl };
}

/** Explicit OFFLINE NCBI stub. Never used on an authorization-denial path. */
function m7213OfflineNcbiStub(record = null) {
  const fetchImpl = async (...args) => {
    const url = String(args[0]);
    if (record) record.push({ label: "M7213_OFFLINE_NCBI_STUB", url });
    if (url.includes("CMD=Get") && url.includes("FORMAT_TYPE=Text") && !url.includes("FORMAT_TYPE=JSON2")) {
      return new Response(`${M7213_SENTINEL.result}\nqseqid\tsacc\tMOCK000001\t1\t100\t1\t100\t100\t1e-20\t100\t100\n`,
        { status: 200, headers: { "Content-Type": "text/plain" } });
    }
    return new Response("QBlastInfoBegin\nStatus=READY\nThereAreHits=yes\nQBlastInfoEnd",
      { status: 200, headers: { "Content-Type": "text/plain" } });
  };
  return { fetchImpl };
}

/**
 * Replace globalThis.fetch with a hard recorder guard. BLAST handlers use
 * globalThis.fetch (no FETCH_IMPL seam through the Worker), so this is the
 * authoritative proof that no NCBI-shaped request escaped on any path.
 */
async function withFetchGuard(fn) {
  const original = globalThis.fetch;
  const records = [];
  globalThis.fetch = async (...args) => {
    records.push(args);
    throw new Error("M7213_OUTBOUND_FETCH_FORBIDDEN");
  };
  try {
    return await fn(records);
  } finally {
    globalThis.fetch = original;
  }
}

/** Labelled OFFLINE CMD=Put stub for the real-mode RID-collision regression. */
async function withOfflinePutStub(rid, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (...args) => {
    // CMD=Put is a form POST: record the target and the form body together.
    calls.push(`${String(args[0])} ${typeof args[1]?.body === "string" ? args[1].body : ""}`);
    return new Response(`QBlastInfoBegin\nRID = ${rid}\nRTOE = 10\nQBlastInfoEnd`, {
      status: 200, headers: { "Content-Type": "text/html" }
    });
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

// ------------------------------------------------------------------- fixtures

const m7213Iso = (offsetMs = 0) => new Date(Date.parse("2026-11-30T00:00:00.000Z") + offsetMs).toISOString();
const m7213Future = () => new Date(Date.now() + 3600 * 1000).toISOString();

async function m7213SignUpHuman(env, label) {
  const auth = createAuth(env, { baseURL: M7213_ORIGIN });
  const email = `${label}-${randomBytes(6).toString("hex")}@example.invalid`;
  const response = await auth.handler(new Request(`${M7213_ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: M7213_ORIGIN },
    body: JSON.stringify({ name: label, email, password: `Pw!${randomBytes(16).toString("hex")}` })
  }));
  assert.equal(response.status, 200, await response.text());
  const cookie = String(response.headers.get("set-cookie") ?? "").split(";")[0];
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
  assert.ok(session?.user?.id);
  return { cookie, owner: `usr_${session.user.id}`, userId: String(session.user.id) };
}

async function m7213Setup() {
  // Real Better Auth SQLite (all migrations, including 0016) as BLAST_DB.
  const authDb = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".sql")).sort()) {
    authDb.exec(readFileSync(new URL(name, dir), "utf8"));
  }
  const { records, fetchImpl } = m7213OutboundRecorder();
  const env = {
    BLAST_DB: authDb,
    AI_AGENT_TOKEN: M7213_OPERATOR_TOKEN,
    FETCH_IMPL: fetchImpl,
    AUTH_ENABLED: "true",
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    MOCK_NCBI: "1",
    NCBI_TOOL: "m7213-offline-tool",
    NCBI_EMAIL: "m7213@example.invalid"
  };
  const sessionA = await m7213SignUpHuman(env, "m7213-owner-a");
  const sessionB = await m7213SignUpHuman(env, "m7213-owner-b");
  const operator = await operatorOwner(M7213_OPERATOR_TOKEN);
  assert.notEqual(sessionA.owner, sessionB.owner);

  const hashA = await hashInput(M7213_FASTA_A);
  const blastRequest = (rid, owner, inputHash, resultTsv = null) => ({
    rid, status: "complete", created_at: m7213Iso(), last_checked_at: null,
    input_hash: inputHash, result_tsv: resultTsv, owner
  });
  const dataset = (owner) => ({
    public_id: M7213_DS_A, owner, project_id: null, sha256: M7213_SHA,
    storage_ref: M7213_SENTINEL.storage, fasta_text: M7213_FASTA_A,
    filename: "m7213.fasta", created_at: m7213Iso(), is_demo: 0
  });
  const { db, state } = createM7213D1({
    blast_requests: [
      blastRequest(M7213_RID_A, sessionA.owner, hashA,
        `# M7213 synthetic\nqseqid\tsacc\t${M7213_SENTINEL.result}\t100\t100\t1\t100\t100\t1e-20\t200\t100\n`),
      blastRequest(M7213_RID_B, sessionB.owner, await hashInput(M7213_FASTA_B), null),
      blastRequest(M7213_RID_OP, operator, await hashInput(M7213_FASTA_C), null),
      blastRequest(M7213_RID_OP2, await operatorOwner(M7213_WRONG_OPERATOR_TOKEN), hashA, null)
    ],
    blast_consents: [],
    audit_events: [],
    datasets: [dataset(sessionA.owner)],
    projects: [],
    jobs: [{ public_id: M7213_JOB_A, plan_id: `plan_${"a".repeat(16)}`, step_id: "m7213_step",
      status: "succeeded", tool_id: "protein.run", inputs_json: JSON.stringify({ dataset_id: M7213_DS_A }),
      params_json: "{}", created_at: m7213Iso() }]
  });
  env.AI_DB = db;

  const now = Date.now();
  const consentA = await issueBlastConsent(db, {
    inputHash: await hashInput(M7213_FASTA_C), database: ALLOWED_DATABASE,
    program: ALLOWED_PROGRAM, owner: sessionA.owner, now
  });

  return { env, db, state, sessionA, sessionB, operator, records, fetchImpl, consentA, hashA };
}

const m7213WorkerFetch = createFetch();

function m7213Request(path, { method = "GET", body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return new Request(`${M7213_ORIGIN}${path}`, init);
}
const m7213Human = (session) => ({ cookie: session.cookie });
const m7213Operator = () => ({ "X-Agent-Token": M7213_OPERATOR_TOKEN });
const m7213BadOperator = () => ({ "X-Agent-Token": "not-the-operator-token" });
const m7213ForgedCookie = () => ({ cookie: "better-auth.session_token=m7213-forged-value",
  "X-Agent-Token": "not-the-operator-token" });
const m7213BodyText = (response) => response.clone().text();
const m7213CallsFor = (state, sql) => state.calls.filter((call) => call.sql === sql);
const m7213IndexOf = (state, sql) => state.calls.findIndex((call) => call.sql === sql);

async function m7213AssertDenied(response, {
  status, code, state, label, checkFetch = true, outbound = [], resultReadsBefore = 0
}) {
  assert.equal(response.status, status, `${label}: status`);
  const text = await m7213BodyText(response);
  assert.equal(text.includes(M7213_SENTINEL.result), false, `${label}: result leaked`);
  assert.equal(text.includes(M7213_SENTINEL.fasta), false, `${label}: FASTA leaked`);
  assert.equal(text.includes(M7213_RID_A), false, `${label}: RID leaked`);
  if (code) assert.equal(JSON.parse(text).code, code, `${label}: code`);
  if (state) {
    assert.equal(m7213CallsFor(state, BLAST_SQL.selectByRid).length, resultReadsBefore,
      `${label}: result row read`);
  }
  if (checkFetch) assert.equal(outbound.length, 0, `${label}: outbound fetch`);
}

// ===========================================================================
// 1-4: every BLAST route requires identity BEFORE any private read or egress
// ===========================================================================

test("M7213 1 anonymous callers cannot read private BLAST rows; history is empty and submit needs public consent", async () => {
  for (const path of [`status/${M7213_RID_A}`, `results/${M7213_RID_A}`]) {
    await withFetchGuard(async (outbound) => {
      const f = await m7213Setup();
      const response = await m7213WorkerFetch(m7213Request(`/api/blast/${path}`), f.env, {});
      await m7213AssertDenied(response, { status: 404, code: "not_found",
        state: f.state, label: `anonymous ${path}`, outbound });
      assert.equal(f.records.length, 0);
    });
  }
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const history = await m7213WorkerFetch(m7213Request("/api/blast/history"), f.env, {});
    assert.equal(history.status, 200);
    assert.deepEqual(await history.json(), { submissions: [], count: 0, mock: true });
    assert.equal(f.records.length, 0);
  });
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const response = await m7213WorkerFetch(m7213Request("/api/blast/submit", {
      method: "POST", body: { fasta: M7213_FASTA_C, database: ALLOWED_DATABASE,
        program: ALLOWED_PROGRAM, consent_token: f.consentA }
    }), f.env, {});
    await m7213AssertDenied(response, { status: 403, code: "consent_owner_mismatch",
      label: "anonymous reuse of private consent", outbound });
    assert.equal(m7213CallsFor(f.state, BLAST_SQL.claimConsent).length, 0);
  });
});

// ===========================================================================
// 5-8: legitimate owner workflows and strict cross-owner separation
// ===========================================================================

test("M7213 2 verified human owner reads status, results and cached/structured results", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    for (const query of ["?format=json", "?format=json&cached=1", "?format=json&structured=1&cached=1"]) {
      const response = await m7213WorkerFetch(
        m7213Request(`/api/blast/results/${M7213_RID_A}${query}`, { headers: m7213Human(f.sessionA) }), f.env, {});
      assert.equal(response.status, 200, `${query}: ${await m7213BodyText(response)}`);
      const text = await m7213BodyText(response);
      assert.equal(text.includes(M7213_SENTINEL.result), true, query);
    }
    const status = await m7213WorkerFetch(
      m7213Request(`/api/blast/status/${M7213_RID_A}`, { headers: m7213Human(f.sessionA) }), f.env, {});
    assert.equal(status.status, 200);
    assert.equal((await status.json()).status, "complete");
    const gate = m7213IndexOf(f.state, BLAST_SQL.selectOwnershipByRid);
    const read = m7213IndexOf(f.state, BLAST_SQL.selectByRid);
    assert.ok(gate >= 0 && read > gate, "authorization must precede the result read");
    assert.equal(outbound.length, 0, "offline MOCK mode must not fetch");
  });
});

test("M7213 3 verified human owner submits in MOCK mode with an owner-bound consent", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const response = await m7213WorkerFetch(m7213Request("/api/blast/submit", {
      method: "POST", headers: m7213Human(f.sessionA),
      body: { fasta: M7213_FASTA_C, database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM,
        consent_token: f.consentA }
    }), f.env, {});
    assert.equal(response.status, 200, await m7213BodyText(response));
    const body = await response.json();
    assert.ok(body.rid);
    const row = f.state.tables.blast_requests.find((item) => item.rid === body.rid);
    assert.equal(row.owner, f.sessionA.owner);
    assert.equal(row.input_hash, await hashInput(M7213_FASTA_C));
    assert.equal(outbound.length, 0);
  });
});

test("M7213 4 cross-owner status/results/cached results: neutral 403 with no sentinel", async () => {
  for (const query of ["", "?format=json", "?format=json&cached=1"]) {
    await withFetchGuard(async (outbound) => {
      const f = await m7213Setup();
      const route = query ? `results/${M7213_RID_A}${query}` : `status/${M7213_RID_A}`;
      const response = await m7213WorkerFetch(
        m7213Request(`/api/blast/${route}`, { headers: m7213Human(f.sessionB) }), f.env, {});
      await m7213AssertDenied(response, { status: 403, code: "no_access", state: f.state,
        label: `cross-owner ${route}`, outbound });
    });
  }
});

test("M7213 5 cross-owner submit with another principal's consent: 403, token unspent", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const response = await m7213WorkerFetch(m7213Request("/api/blast/submit", {
      method: "POST", headers: m7213Human(f.sessionB),
      body: { fasta: M7213_FASTA_C, database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM,
        consent_token: f.consentA }
    }), f.env, {});
    await m7213AssertDenied(response, { status: 403, code: "consent_owner_mismatch",
      label: "cross-owner submit", outbound });
    assert.equal(f.state.tables.blast_consents[0].used_at, null, "denied consent must not be burned");
  });
});

test("M7213 6 guessed/unknown RID: neutral 404 for anonymous and authenticated callers", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const response = await m7213WorkerFetch(m7213Request(
      `/api/blast/results/${M7213_RID_GUESS}?format=json`, { headers: m7213Human(f.sessionA) }), f.env, {});
    await m7213AssertDenied(response, { status: 404, code: "not_found", state: f.state,
      label: "guessed RID", outbound });
  });
});

// ===========================================================================
// 7-13: principal kinds, scopes and invalid credentials
// ===========================================================================

test("M7213 7 operator token reads its own owner_ rows; human cannot", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    for (const route of [`status/${M7213_RID_OP}`, `results/${M7213_RID_OP}?format=json`]) {
      const ok = await m7213WorkerFetch(m7213Request(`/api/blast/${route}`,
        { headers: m7213Operator() }), f.env, {});
      assert.equal(ok.status, 200, `${route}: ${await m7213BodyText(ok)}`);
    }
    const resultReadsBefore = m7213CallsFor(f.state, BLAST_SQL.selectByRid).length;
    const denied = await m7213WorkerFetch(m7213Request(
      `/api/blast/results/${M7213_RID_OP}?format=json`, { headers: m7213Human(f.sessionA) }), f.env, {});
    await m7213AssertDenied(denied, { status: 403, code: "no_access", state: f.state,
      label: "human on operator row", outbound, resultReadsBefore });
  });
});

test("M7213 8 operator token on a human-owned row is denied", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const response = await m7213WorkerFetch(m7213Request(
      `/api/blast/results/${M7213_RID_A}?format=json`, { headers: m7213Operator() }), f.env, {});
    await m7213AssertDenied(response, { status: 403, code: "no_access", state: f.state,
      label: "operator on human row", outbound });
  });
});

test("M7213 9 wrong operator scope and invalid operator token are denied", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const wrongScope = await m7213WorkerFetch(m7213Request(
      `/api/blast/results/${M7213_RID_OP2}?format=json`, { headers: m7213Operator() }), f.env, {});
    await m7213AssertDenied(wrongScope, { status: 403, code: "no_access", state: f.state,
      label: "wrong operator scope", outbound });
    const resultReadsBefore = m7213CallsFor(f.state, BLAST_SQL.selectByRid).length;
    const invalid = await m7213WorkerFetch(m7213Request(
      `/api/blast/status/${M7213_RID_OP}`, { headers: m7213BadOperator() }), f.env, {});
    await m7213AssertDenied(invalid, { status: 404, code: "not_found", state: f.state,
      label: "invalid operator token", outbound, resultReadsBefore });
  });
});

test("M7213 10 expired/forged human cookie is anonymous even with a bad token", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const response = await m7213WorkerFetch(m7213Request(
      `/api/blast/results/${M7213_RID_A}?format=json`, { headers: m7213ForgedCookie() }), f.env, {});
    await m7213AssertDenied(response, { status: 404, state: f.state,
      label: "forged cookie", outbound });
  });
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    // A genuinely expired server-side session row must not authorise a read.
    f.env.BLAST_DB.prepare('UPDATE session SET "expiresAt" = ? WHERE "userId" = ?')
      .run(Date.now() - 1000, f.sessionA.userId);
    const response = await m7213WorkerFetch(m7213Request(
      `/api/blast/results/${M7213_RID_A}?format=json`, { headers: m7213Human(f.sessionA) }), f.env, {});
    await m7213AssertDenied(response, { status: 404, state: f.state,
      label: "expired session", outbound });
  });
});

// ===========================================================================
// 14-18: consent lifecycle fail-closed
// ===========================================================================

async function m7213Submit(f, session, body, headers = {}) {
  return m7213WorkerFetch(m7213Request("/api/blast/submit", {
    method: "POST", headers: { ...m7213Human(session), ...headers }, body
  }), f.env, {});
}

test("M7213 11 missing consent is rejected before any egress", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const response = await m7213Submit(f, f.sessionA, {
      fasta: M7213_FASTA_C, database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM
    });
    await m7213AssertDenied(response, { status: 403, code: "consent_missing", label: "missing consent", outbound });
  });
});

test("M7213 12 single-use consent cannot be replayed", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const body = { fasta: M7213_FASTA_C, database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM,
      consent_token: f.consentA };
    const first = await m7213Submit(f, f.sessionA, body);
    assert.equal(first.status, 200, await m7213BodyText(first));
    const replay = await m7213Submit(f, f.sessionA, body);
    await m7213AssertDenied(replay, { status: 403, code: "consent_used", label: "replayed consent", outbound });
  });
});

test("M7213 13 expired consent is rejected", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const token = await issueBlastConsent(f.db, {
      inputHash: await hashInput(M7213_FASTA_C), database: ALLOWED_DATABASE,
      program: ALLOWED_PROGRAM, owner: f.sessionA.owner, ttlSeconds: -10
    });
    const response = await m7213Submit(f, f.sessionA, {
      fasta: M7213_FASTA_C, database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM, consent_token: token
    });
    await m7213AssertDenied(response, { status: 403, code: "consent_expired", label: "expired consent", outbound });
  });
});

test("M7213 14 resume-by-RID is owner-scoped and cannot resume another user's job", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const body = { fasta: M7213_FASTA_A, database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM,
      rid: M7213_RID_A };
    const denied = await m7213Submit(f, f.sessionB, body);
    await m7213AssertDenied(denied, { status: 404, code: "not_found", label: "cross-owner resume", outbound });
    // The full row (including result_tsv) must not be read before authorization.
    const gateIndex = m7213IndexOf(f.state, BLAST_SQL.selectOwnershipByRid);
    const fullIndex = m7213IndexOf(f.state, BLAST_SQL.selectByRid);
    assert.ok(gateIndex >= 0, "resume must resolve ownership first");
    assert.ok(fullIndex === -1 || fullIndex > gateIndex,
      "cross-owner resume must not read result_tsv before the owner check");
    const allowed = await m7213Submit(f, f.sessionA, body);
    assert.equal(allowed.status, 200, await m7213BodyText(allowed));
    assert.equal((await allowed.json()).resumed, true);
  });
});

test("M7213 14b identical-FASTA MOCK resubmission cannot steal a RID or its cached result", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const hash = await hashInput(M7213_FASTA_C);
    const consentB = await issueBlastConsent(f.db, {
      inputHash: hash, database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM,
      owner: f.sessionB.owner, now: Date.now()
    });
    const first = await m7213Submit(f, f.sessionA, {
      fasta: M7213_FASTA_C, database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM,
      consent_token: f.consentA
    });
    assert.equal(first.status, 200, await m7213BodyText(first));
    const { rid } = await first.json();
    const row = f.state.tables.blast_requests.find((item) => item.rid === rid);
    assert.equal(row.owner, f.sessionA.owner);

    // A caches a labelled private result body on that deterministic RID.
    row.status = "complete";
    row.result_tsv = `# M7213 cached\nqseqid\tsacc\t${M7213_SENTINEL.result}\t100\t100\t1\t100\t100\t1e-20\t200\t100\n`;
    const readByA = async () => m7213WorkerFetch(
      m7213Request(`/api/blast/results/${rid}?format=json&cached=1`, { headers: m7213Human(f.sessionA) }),
      f.env, {});
    const cached = await readByA();
    assert.equal(cached.status, 200);
    assert.equal((await cached.text()).includes(M7213_SENTINEL.result), true);

    const beforeCalls = f.state.calls.length;
    const second = await m7213Submit(f, f.sessionB, {
      fasta: M7213_FASTA_C, database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM,
      consent_token: consentB
    });
    await m7213AssertDenied(second, { status: 404, code: "not_found",
      label: "identical FASTA takeover", outbound });
    const writes = f.state.calls.slice(beforeCalls).filter((call) => call.kind === "run");
    assert.equal(writes.length, 0, "a refused resubmission must not write D1");
    assert.equal(row.owner, f.sessionA.owner, "RID ownership must stay immutable");
    assert.equal(row.result_tsv.includes(M7213_SENTINEL.result), true, "cached body must survive");
    assert.equal(f.state.tables.blast_consents.find((item) => item.token === consentB).used_at, null,
      "B's consent must not be burned by a pre-check refusal");

    const stillA = await readByA();
    assert.equal(stillA.status, 200);
    assert.equal((await stillA.text()).includes(M7213_SENTINEL.result), true);
    const resultReadsBefore = m7213CallsFor(f.state, BLAST_SQL.selectByRid).length;
    const stolen = await m7213WorkerFetch(
      m7213Request(`/api/blast/results/${rid}?format=json&cached=1`, { headers: m7213Human(f.sessionB) }),
      f.env, {});
    await m7213AssertDenied(stolen, { status: 403, code: "no_access", state: f.state,
      label: "cross-owner cached result after takeover attempt", outbound, resultReadsBefore });
  });
});

test("M7213 14c real-mode provider RID collision is refused immediately before INSERT", async () => {
  const f = await m7213Setup();
  const foreign = f.state.tables.blast_requests.find((row) => row.rid === M7213_RID_B);
  foreign.status = "complete";
  foreign.result_tsv = `# M7213 foreign\nqseqid\tsacc\t${M7213_SENTINEL.result}\t100\t100\t1\t100\t100\t1e-20\t200\t100\n`;
  const ownerBefore = foreign.owner;
  const bodyBefore = foreign.result_tsv;
  const insertsBefore = m7213CallsFor(f.state, BLAST_SQL.insert).length;

  await withOfflinePutStub(M7213_RID_B, async (calls) => {
    // handleSubmit is called directly so the labelled OFFLINE stub, not MOCK,
    // supplies the provider-issued (foreign-owned) RID.
    const response = await handleSubmit(m7213Request("/api/blast/submit", {
      method: "POST",
      body: { fasta: M7213_FASTA_C, database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM,
        consent_token: f.consentA }
    }), { ...f.env, MOCK_NCBI: "0" }, {
      now: Date.now(),
      principal: { kind: "human", owner: f.sessionA.owner, userId: f.sessionA.userId }
    });
    assert.equal(response.status, 404, await m7213BodyText(response));
    assert.equal((await response.json()).code, "not_found");
    assert.equal(calls.length, 1, "exactly one labelled OFFLINE CMD=Put call");
    assert.equal(String(calls[0]).includes(BLAST_API_URL), true);
    assert.equal(String(calls[0]).includes("CMD=Put"), true);
  });

  assert.equal(m7213CallsFor(f.state, BLAST_SQL.insert).length, insertsBefore, "no INSERT after refusal");
  assert.equal(foreign.owner, ownerBefore, "foreign owner unchanged");
  assert.equal(foreign.result_tsv, bodyBefore, "foreign cached body unchanged");
});

// ===========================================================================
// 19-21: provider failure, store fault, call order
// ===========================================================================

test("M7213 15 provider egress failure is typed and never fabricates a result", async () => {
  const f = await m7213Setup();
  // A terminal cached row never polls NCBI; make it non-terminal first.
  f.state.tables.blast_requests.find((row) => row.rid === M7213_RID_A).status = "running";
  const offEnv = { ...f.env, MOCK_NCBI: "0" };
  const attempts = [];
  const fetchImpl = async (...args) => {
    attempts.push(args[0]);
    throw new Error("M7213_OUTBOUND_FETCH_FORBIDDEN");
  };
  const response = await handleStatus(M7213_RID_A,
    m7213Request(`/api/blast/status/${M7213_RID_A}`), offEnv,
    { now: Date.now(), fetchImpl });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.state, "unavailable");
  assert.equal(body.evidence.error_code, "network_error");
  assert.equal(String(attempts[0]).includes(BLAST_API_URL), true);
  assert.equal(attempts.length, 1);
});

test("M7213 16 D1 fault is fail-closed 503 with no result read and no fetch", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    f.db.__fault = true;
    for (const route of [`status/${M7213_RID_A}`, "history"]) {
      const response = await m7213WorkerFetch(
        m7213Request(`/api/blast/${route}`, { headers: m7213Human(f.sessionA) }), f.env, {});
      assert.equal(response.status, 503, route);
      assert.equal((await m7213BodyText(response)).includes(M7213_SENTINEL.result), false);
      assert.equal(outbound.length, 0);
    }
  });
});

test("M7213 17 metadata authorization SELECT strictly precedes result reads and egress", async () => {
  const f = await m7213Setup();
  const request = m7213Request(`/api/blast/results/${M7213_RID_A}?format=json`,
    { headers: m7213Human(f.sessionA) });
  const { fetchImpl } = m7213OfflineNcbiStub();
  const outbound = [];
  const recordingFetch = async (...args) => {
    f.state.calls.push({ sql: "M7213_OUTBOUND", kind: "outbound", values: [String(args[0])] });
    outbound.push(args[0]);
    return fetchImpl(...args);
  };
  const access = await authorizeBlastRequest(request, f.env, M7213_RID_A);
  assert.equal(access.allowed, true);
  const response = await handleResults(M7213_RID_A, request, { ...f.env, MOCK_NCBI: "0" },
    { now: Date.now(), fetchImpl: recordingFetch });
  assert.equal(response.status, 200, await m7213BodyText(response));
  const gateIndex = m7213IndexOf(f.state, BLAST_SQL.selectOwnershipByRid);
  const resultIndex = m7213IndexOf(f.state, BLAST_SQL.selectByRid);
  const outboundIndex = f.state.calls.findIndex((call) => call.sql === "M7213_OUTBOUND");
  assert.ok(gateIndex >= 0 && resultIndex > gateIndex, "gate before stored result");
  assert.ok(outboundIndex > gateIndex && outboundIndex > resultIndex, "gate before NCBI egress");
  assert.equal(outbound.length, 1, "a results retrieval makes one globally paced CMD=Get contact");
});

// ===========================================================================
// 22-25: dataset ownership resolution is narrow and actually used
// ===========================================================================

test("M7213 18 ownership SQL projections exclude sequence-bearing columns", () => {
  const sqls = [SQL.getDatasetOwnership, PROVIDER_SQL.getDatasetOwnership];
  for (const sql of sqls) {
    assert.match(sql, /owner/i);
    assert.match(sql, /project_id/i);
    for (const forbidden of ["fasta_text", "storage_ref", "content", "sequence"]) {
      assert.equal(new RegExp(forbidden, "i").test(sql), false, `${forbidden} in ${sql}`);
    }
  }
  assert.match(PROVIDER_SQL.getDatasetOwnership, /sha256/i, "provider consent needs the dataset hash");
  assert.match(SQL.getDataset, /SELECT \*/, "full-row statement remains for approve.js");
});

test("M7213 19 verifyOwnedDataset uses the narrow provider projection", async () => {
  const f = await m7213Setup();
  const before = f.state.calls.length;
  const result = await verifyOwnedDataset(f.db, M7213_DS_A, f.sessionA.owner);
  assert.equal(result.error, null);
  assert.equal(result.dataset.sha256, M7213_SHA);
  const calls = f.state.calls.slice(before);
  assert.equal(calls.some((call) => call.sql === PROVIDER_SQL.getDatasetOwnership), true);
  assert.equal(calls.some((call) => call.sql === PROVIDER_SQL.getDatasetByPublicId), false);
  assert.equal(JSON.stringify(calls).includes(M7213_SENTINEL.fasta), false);
});

test("M7213 20 Galaxy artifact authorization uses the narrow AI projection", async () => {
  const f = await m7213Setup();
  f.state.tables.datasets[0].owner = f.operator;
  const before = f.state.calls.length;
  const access = await authorizeGalaxyArtifact(
    m7213Request(`/api/providers/galaxy/datasets/art_${"a".repeat(16)}/metadata`,
      { headers: m7213Operator() }),
    f.env, { dataset_id: M7213_DS_A });
  assert.equal(access.response, undefined);
  assert.equal(access.allowed, true);
  const calls = f.state.calls.slice(before);
  assert.equal(calls.some((call) => call.sql === SQL.getDatasetOwnership), true);
  assert.equal(calls.some((call) => call.sql === SQL.getDataset), false);
});

test("M7213 21 legacy run ownership uses the narrow AI projection", async () => {
  const f = await m7213Setup();
  const before = f.state.calls.length;
  const access = await authorizeRunAccess(
    m7213Request(`/api/ai/runs/${M7213_JOB_A}`, { headers: m7213Human(f.sessionA) }),
    f.env, M7213_JOB_A);
  assert.equal(access.response, undefined);
  assert.equal(access.allowed, true);
  const calls = f.state.calls.slice(before);
  assert.equal(calls.some((call) => call.sql === SQL.getDatasetOwnership), true);
  assert.equal(calls.some((call) => call.sql === SQL.getDataset), false);
});

test("M7213 22 cross-owner legacy run and Galaxy artifact remain denied", async () => {
  const f = await m7213Setup();
  const run = await authorizeRunAccess(
    m7213Request(`/api/ai/runs/${M7213_JOB_A}`, { headers: m7213Human(f.sessionB) }),
    f.env, M7213_JOB_A);
  assert.equal(run.allowed, undefined);
  assert.equal(run.response.status, 403);
  const artifact = await authorizeGalaxyArtifact(
    m7213Request(`/api/providers/galaxy/datasets/art_${"a".repeat(16)}/metadata`,
      { headers: { "X-Agent-Token": M7213_WRONG_OPERATOR_TOKEN } }),
    f.env, { dataset_id: M7213_DS_A });
  assert.equal(artifact.allowed, undefined);
  assert.equal(artifact.response.status, 401);
});

// Regression: the HTTP approval gate must pass its resolved owner into
// handleApprove. A fifth, ignored argument previously minted a NULL-owner
// consent token, which the authenticated submit gate always rejected (403).
test("M7213 23 HTTP approval binds BLAST consent to the verified human owner", async () => {
  await withFetchGuard(async (outbound) => {
    const f = await m7213Setup();
    const human = m7213Human(f.sessionA);
    const created = await m7213WorkerFetch(m7213Request("/api/ai/requests", {
      method: "POST",
      headers: human,
      body: {
        text: "Identify taxa for these 16S rRNA sequences using BLASTN",
        fasta: M7213_FASTA_A,
        filename: "m7213.fasta"
      }
    }), f.env, {});
    assert.equal(created.status, 200, await m7213BodyText(created));
    const requestBody = await created.clone().json();

    const approved = await m7213WorkerFetch(m7213Request(`/api/ai/plans/${requestBody.plan_id}/approve`, {
      method: "POST",
      headers: human,
      body: {
        approvals: [{ step_id: "step_1", approved: true, consent_granted: true }],
        consents: ["external-blast"]
      }
    }), f.env, {});
    assert.equal(approved.status, 200, await m7213BodyText(approved));
    const approval = await approved.clone().json();
    const stored = f.state.tables.blast_consents.find((row) => row.token === approval.blast_consent?.token);
    assert.ok(stored, "approval must persist exactly one consent record");
    assert.equal(stored.owner, f.sessionA.owner, "consent must be owner-bound at issuance");

    const submitted = await m7213WorkerFetch(m7213Request("/api/blast/submit", {
      method: "POST",
      headers: human,
      body: {
        fasta: M7213_FASTA_A,
        database: ALLOWED_DATABASE,
        program: ALLOWED_PROGRAM,
        consent_token: approval.blast_consent.token
      }
    }), f.env, {});
    assert.equal(submitted.status, 200, await m7213BodyText(submitted));
    assert.equal((await submitted.clone().json()).status, "queued");
    assert.equal(outbound.length, 0, "mock mode must not contact NCBI");
    assert.equal(stored.used_at !== null, true, "the single-use consent is consumed by submit");
  });
});
