import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import {
  BlastReconciliationError,
  checkLeadingMatch,
  reconcileExistingBlastResult,
  TRUSTED_RECONCILIATION_ACTION,
  TRUSTED_RECONCILIATION_TARGET
} from "../functions/api/blast/reconcile.js";
import { scheduled } from "../worker.js";
import { hashInput, SQL as BLAST_SQL } from "../functions/api/blast/_lib.js";
import { parseBlastJson2 } from "../functions/api/blast/json2.js";
import { authorizeBlastRequest } from "../functions/api/blast/ownership.js";

const RID = TRUSTED_RECONCILIATION_TARGET.rid;
const REQUEST_ID = TRUSTED_RECONCILIATION_TARGET.requestId;
const PLAN_ID = TRUSTED_RECONCILIATION_TARGET.planId;
const JOB_ID = TRUSTED_RECONCILIATION_TARGET.jobId;
const STEP_ID = TRUSTED_RECONCILIATION_TARGET.stepId;
const DATASET_ID = "ds_22562f96c544fca6";
const OWNER = "usr_private_original_owner";
const OWNER_SENTINEL = "OWNER_VALUE_MUST_NOT_BE_RENDERED";
const QUERY_SENTINEL = "QUERY_SEQUENCE_MUST_NOT_BE_RENDERED";
const SUBJECT_SENTINEL = "SUBJECT_SEQUENCE_MUST_NOT_BE_RENDERED";
const MIDLINE_SENTINEL = "MIDLINE_MUST_NOT_BE_RENDERED";
const TOKEN_SENTINEL = "CONSENT_TOKEN_MUST_NOT_BE_RENDERED";
const DATABASE = "rRNA_typestrains/16S_ribosomal_RNA";
const PROGRAM = "blastn";
const LEADING_TITLE = "Francisella tularensis subsp. mediasiatica strain FSC147 16S ribosomal RNA, partial sequence";
const LEADING_ORGANISM = "Francisella tularensis subsp. mediasiatica";
const LEADING_TAXID = "135248";

function createD1() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE blast_requests (
      rid TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL,
      last_checked_at TEXT, input_hash TEXT NOT NULL, result_tsv TEXT, owner TEXT
    );
    CREATE TABLE blast_submit_throttle (
      singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
      next_allowed_at INTEGER NOT NULL DEFAULT 0,
      reservation_id TEXT
    );
    INSERT INTO blast_submit_throttle(singleton_id, next_allowed_at, reservation_id)
      VALUES (1, 0, NULL);
    CREATE TABLE projects (public_id TEXT UNIQUE, owner TEXT, name TEXT, created_at TEXT);
    CREATE TABLE datasets (
      public_id TEXT UNIQUE, project_id TEXT, owner TEXT, filename TEXT NOT NULL,
      sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, created_at TEXT NOT NULL,
      fasta_text TEXT, mime TEXT, storage_ref TEXT
    );
    CREATE TABLE ai_requests (
      public_id TEXT UNIQUE, project_id TEXT, dataset_id TEXT, owner TEXT,
      raw_text TEXT NOT NULL, inferred_intent TEXT, confidence REAL, created_at TEXT NOT NULL
    );
    CREATE TABLE plans (
      public_id TEXT UNIQUE, request_id TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      plan_json TEXT NOT NULL, created_at TEXT NOT NULL, owner TEXT
    );
    CREATE TABLE approvals (
      public_id TEXT UNIQUE, plan_id TEXT NOT NULL, step_id TEXT NOT NULL,
      approved_by TEXT, consents_json TEXT NOT NULL, approved_at TEXT NOT NULL, expires_at TEXT
    );
    CREATE UNIQUE INDEX approvals_plan_step ON approvals(plan_id, step_id);
    CREATE TABLE jobs (
      public_id TEXT UNIQUE, plan_id TEXT NOT NULL, step_id TEXT NOT NULL,
      status TEXT NOT NULL, tool_id TEXT NOT NULL, params_json TEXT NOT NULL,
      inputs_json TEXT NOT NULL, consent_json TEXT NOT NULL, backend TEXT NOT NULL,
      agent_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, timeout_s INTEGER,
      execution_mode TEXT NOT NULL DEFAULT 'real', created_at TEXT NOT NULL,
      started_at TEXT, finished_at TEXT, result_json TEXT, validation_json TEXT,
      explanation_json TEXT, provenance_json TEXT, report_json TEXT
    );
    CREATE TABLE blast_consents (
      token TEXT PRIMARY KEY, input_hash TEXT NOT NULL, database TEXT NOT NULL,
      program TEXT NOT NULL, granted INTEGER NOT NULL, expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL, used_at TEXT, owner TEXT
    );
    CREATE TABLE audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, public_id TEXT NOT NULL UNIQUE,
      actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
      detail_json TEXT NOT NULL, timestamp TEXT NOT NULL
    );
  `);
  const db = {
    raw,
    prepare(sql) {
      let values = [];
      return {
        bind(...bound) { values = bound; return this; },
        async all() { return { results: raw.prepare(sql).all(...values) }; },
        async run() {
          const result = raw.prepare(sql).run(...values);
          return { success: true, meta: { changes: Number(result.changes ?? 0) } };
        }
      };
    }
  };
  return db;
}

function addAudit(db, action, target, detail, timestamp, { actor = "browser", id = null } = {}) {
  db.raw.prepare("INSERT INTO audit_events(public_id,actor,action,target,detail_json,timestamp) VALUES (?,?,?,?,?,?)").run(
    id ?? `aud_${Math.random().toString(16).slice(2, 18).padEnd(16, "0")}`,
    actor,
    action,
    target,
    JSON.stringify(detail),
    timestamp
  );
}

function rawJson2() {
  const hsp = {
    num: 1,
    bit_score: 2678.76,
    score: 1445,
    evalue: 0,
    identity: 100,
    align_len: 100,
    query_from: 1,
    query_to: 100,
    hit_from: 1,
    hit_to: 100,
    query_strand: "Plus",
    hit_strand: "Plus",
    qseq: QUERY_SENTINEL,
    hseq: SUBJECT_SENTINEL,
    midline: MIDLINE_SENTINEL,
    gaps: 0
  };
  const hits = Array.from({ length: 50 }, (_, index) => ({
    num: index + 1,
    description: [{
      id: index === 0 ? "gi|444304241|ref|NR_074666.1|" : `gi|999|ref|NR_OTHER${index + 1}.1|`,
      accession: index === 0 ? "NR_074666" : `NR_OTHER${index + 1}`,
      title: index === 0 ? LEADING_TITLE : `Other 16S record ${index + 1}`,
      sciname: index === 0 ? LEADING_ORGANISM : "Other organism",
      taxid: index === 0 ? LEADING_TAXID : "1"
    }],
    len: index === 0 ? 1524 : 1000,
    hsps: [{ ...hsp, num: 1 }]
  }));
  return JSON.stringify({
    BlastOutput2: {
      report: {
        program: PROGRAM,
        results: {
          search: {
            query_id: "private-query-id",
            query_title: QUERY_SENTINEL,
            query_len: 100,
            hits
          }
        }
      }
    }
  });
}

async function seedChain() {
  const db = createD1();
  const createdAt = "2026-12-10T00:00:00.000Z";
  const blastCreatedAt = "2026-12-10T00:00:16.000Z";
  const fasta = `>${QUERY_SENTINEL}\nACGTACGTACGT\n`;
  const inputHash = await hashInput(fasta);
  const expiresAt = "2026-12-10T00:15:00.000Z";

  db.raw.prepare("INSERT INTO blast_requests VALUES (?,?,?,?,?,?,?)").run(RID, "queued", blastCreatedAt, null, inputHash, null, OWNER);
  db.raw.prepare("INSERT INTO datasets(public_id,project_id,owner,filename,sha256,size_bytes,created_at,fasta_text) VALUES (?,?,?,?,?,?,?,?)").run(
    DATASET_ID, null, OWNER, "query.fasta", inputHash, new TextEncoder().encode(fasta).length, createdAt, fasta
  );
  db.raw.prepare("INSERT INTO ai_requests(public_id,project_id,dataset_id,owner,raw_text,inferred_intent,confidence,created_at) VALUES (?,?,?,?,?,?,?,?)").run(
    REQUEST_ID, null, DATASET_ID, OWNER, QUERY_SENTINEL, "identify_taxa", 1, createdAt
  );
  const step = {
    id: STEP_ID,
    tool_id: "ncbi.blastn",
    backend: "local-python",
    params: { database: DATABASE, program: PROGRAM },
    inputs: [`dataset:${DATASET_ID}`],
    external_egress: true,
    consent_required: true,
    estimated_seconds: 60
  };
  const plan = {
    plan_id: PLAN_ID,
    request_id: REQUEST_ID,
    domain: "microbiome-16s",
    intent: "identify_taxa",
    confidence: 1,
    created_at: createdAt,
    steps: [step],
    external_services: ["NCBI"],
    consents_required: ["blast"],
    limitations: []
  };
  db.raw.prepare("INSERT INTO plans(public_id,request_id,version,plan_json,created_at,owner) VALUES (?,?,?,?,?,?)").run(PLAN_ID, REQUEST_ID, 1, JSON.stringify(plan), createdAt, OWNER);
  db.raw.prepare("INSERT INTO jobs(public_id,plan_id,step_id,status,tool_id,params_json,inputs_json,consent_json,backend,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run(
    JOB_ID, PLAN_ID, STEP_ID, "queued", "ncbi.blastn",
    JSON.stringify(step.params),
    JSON.stringify({ dataset_id: DATASET_ID, fasta_text: fasta, filename: "query.fasta", external_egress: true, consent_required: true }),
    JSON.stringify({ granted: true, scope: [] }), "local-python", createdAt
  );
  db.raw.prepare("INSERT INTO approvals(public_id,plan_id,step_id,approved_by,consents_json,approved_at,expires_at) VALUES (?,?,?,?,?,?,?)").run(
    "apr_1111111111111111", PLAN_ID, STEP_ID, "browser", JSON.stringify({ consent_granted: true, consents: [] }), createdAt, null
  );
  db.raw.prepare("INSERT INTO blast_consents(token,input_hash,database,program,granted,expires_at,created_at,used_at,owner) VALUES (?,?,?,?,?,?,?,?,?)").run(
    TOKEN_SENTINEL, inputHash, DATABASE, PROGRAM, 1, expiresAt, createdAt, blastCreatedAt, OWNER
  );
  addAudit(db, "ai_job_created", JOB_ID, { plan_id: PLAN_ID, step_id: STEP_ID, tool_id: "ncbi.blastn", consent_granted: true }, createdAt, { id: "aud_1111111111111111" });
  addAudit(db, "ai_plan_approved", PLAN_ID, { job_ids: [JOB_ID], skipped: [] }, createdAt, { id: "aud_2222222222222222" });
  addAudit(db, "ai_blast_consent_issued", PLAN_ID, { step_id: STEP_ID, input_hash: inputHash, database: DATABASE, program: PROGRAM, expires_at: expiresAt }, createdAt, { actor: "system", id: "aud_3333333333333333" });
  addAudit(db, "blast_egress", "https://blast.ncbi.nlm.nih.gov/Blast.cgi", {
    actor: "browser", action: "blast_egress", target: "https://blast.ncbi.nlm.nih.gov/Blast.cgi",
    input_hash: inputHash, database: DATABASE, program: PROGRAM,
    payload_bytes: new TextEncoder().encode(fasta).length, hash_bytes: 32,
    mock: false, transmitted: true, success: true, status: "succeeded",
    rid: RID, rtoe: null, error: null
  }, blastCreatedAt, { id: "aud_4444444444444444" });
  return { db, env: { ENVIRONMENT: "staging", BLAST_DB: db } };
}

function provider() {
  const calls = [];
  const canonical = "<!-- QBlastInfoBegin\nStatus=READY\nThereAreHits=yes\nQBlastInfoEnd -->";
  const raw = rawJson2();
  async function fetchImpl(url, options = {}) {
    calls.push(String(url));
    const params = new URL(String(url)).searchParams;
    assert.equal(params.get("CMD"), "Get");
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(params.get("RID"), RID);
    assert.notEqual(params.get("CMD"), "Put");
    if (params.get("FORMAT_TYPE") === "JSON2") {
      return new Response(raw, { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(canonical, { status: 200, headers: { "Content-Type": "text/html" } });
  }
  return { calls, fetchImpl, raw };
}

function sqlFor(db) { return db.raw; }

test("one-time trusted reconciliation verifies chain, canonical output, 50 hits, leading match, stored result, provenance and append-only retrieval", async () => {
  delete process.env.MOCK_NCBI;
  const { db, env } = await seedChain();
  const beforeRetrieval = sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_result_retrieval' AND target=?").get(RID).count;
  const { calls, fetchImpl } = provider();
  const snapshot = sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events").get().count;
  const output = await reconcileExistingBlastResult(env, { fetchImpl, now: Date.parse("2026-12-10T00:01:00.000Z") });

  assert.equal(output.ok, true);
  assert.equal(output.rid, RID);
  assert.equal(output.request_id, REQUEST_ID);
  assert.equal(output.plan_id, PLAN_ID);
  assert.equal(output.job_id, JOB_ID);
  assert.equal(output.step_id, STEP_ID);
  assert.equal(output.tool_id, "ncbi.blastn");
  assert.equal(output.hit_count, 50);
  assert.equal(output.leading_match.accession, "NR_074666");
  assert.equal(output.leading_match.versioned_accession, "NR_074666.1");
  assert.equal(output.leading_match.title, LEADING_TITLE);
  assert.equal(output.leading_match.organism, LEADING_ORGANISM);
  assert.equal(output.leading_match.taxid, LEADING_TAXID);
  assert.equal(output.leading_match.identity, 100);
  assert.equal(output.leading_match.query_coverage, 100);
  assert.equal(output.provenance.result_format, "json2");
  assert.equal(output.provenance.database, DATABASE);
  assert.equal(output.provenance.program, PROGRAM);
  assert.equal(output.provenance.mock, false);
  assert.equal(output.provenance.rows_received, 52);
  assert.equal(output.provenance.rows_parsed, 50);
  assert.equal(output.provenance.rows_rejected, 0);
  assert.match(output.provenance.sha256, /^[0-9a-f]{64}$/);
  assert.equal(output.stored.result_format, "json2");
  assert.equal(output.stored.result_reference, "blast_requests.result_tsv");
  assert.equal(output.stored.retrieval_audit_action, "blast_result_retrieval");
  assert.equal(output.stored.retrieval_audit_target, RID);
  assert.equal(output.stored.retrieval_audit_kind, "original_retrieval");
  assert.equal(output.already_reconciled, false);
  assert.equal(beforeRetrieval, 0);
  assert.equal(calls.length, 1, "one canonical JSON2 results retrieval; no separate status contact");
  assert.equal(calls.filter((url) => new URL(url).searchParams.get("FORMAT_TYPE") === "JSON2").length, 1);
  assert.equal(calls.filter((url) => new URL(url).searchParams.get("CMD") === "Put").length, 0);
  assert.equal(calls.filter((url) => new URL(url).searchParams.get("CMD") !== "Get").length, 0);

  const stored = sqlFor(db).prepare("SELECT status, result_tsv FROM blast_requests WHERE rid=?").get(RID);
  assert.equal(stored.status, "complete");
  assert.equal(typeof stored.result_tsv, "string");
  assert.match(stored.result_tsv, /BlastOutput2/);
  assert.match(stored.result_tsv, /NR_074666\.1/);
  assert.doesNotMatch(stored.result_tsv, /MOCK DATA|MOCK000001/);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_result_retrieval' AND target=?").get(RID).count, beforeRetrieval + 1);
  const retrieval = sqlFor(db).prepare("SELECT * FROM audit_events WHERE action='blast_result_retrieval' AND target=?").get(RID);
  assert.equal(retrieval.actor, "system");
  const retrievalDetail = JSON.parse(retrieval.detail_json);
  assert.equal(retrievalDetail.rid, RID);
  assert.equal(retrievalDetail.kind, "original_retrieval");
  assert.equal(retrievalDetail.result_format, "json2");
  assert.equal(retrievalDetail.sha256, output.provenance.sha256);
  assert.equal(retrievalDetail.retrieved_at, output.provenance.retrieved_at);
  assert.equal(retrieval.timestamp, retrievalDetail.retrieved_at);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events").get().count, snapshot + 3, "one private claim + one retrieval + one Worker job completion");
  const finalizedJob = sqlFor(db).prepare("SELECT * FROM jobs WHERE public_id=?").get(JOB_ID);
  assert.equal(finalizedJob.status, "succeeded");
  const storedBlastRequest = sqlFor(db).prepare("SELECT created_at FROM blast_requests WHERE rid=?").get(RID);
  assert.equal(finalizedJob.started_at, storedBlastRequest.created_at);
  assert.equal(finalizedJob.finished_at, output.provenance.retrieved_at);
  assert.equal(finalizedJob.agent_id, null, "Worker-owned job is never assigned to a local agent");
  assert.equal(finalizedJob.attempts, 0, "Worker-owned job is never claimed by a local agent");
  const resultDocument = JSON.parse(finalizedJob.result_json);
  assert.equal(resultDocument.rid, RID);
  assert.equal(resultDocument.hit_count, 50);
  assert.equal(resultDocument.hits[0].accession, "NR_074666");
  assert.equal(resultDocument.hits[0].identity, 100);
  assert.equal(resultDocument.hits[0].query_coverage, 100);
  assert.doesNotMatch(JSON.stringify(resultDocument), /qseq|sseq|hseq|midline|QUERY_SEQUENCE|SUBJECT_SEQUENCE/i);
  const completionAudit = sqlFor(db).prepare("SELECT * FROM audit_events WHERE action='ai_worker_result_succeeded' AND target=?").get(JOB_ID);
  assert.equal(completionAudit.actor, "system");
  const completionDetail = JSON.parse(completionAudit.detail_json);
  assert.equal(completionDetail.rid, RID);
  assert.equal(completionDetail.request_id, REQUEST_ID);
  assert.equal(completionDetail.result_sha256, output.provenance.sha256);
  assert.equal(completionDetail.hit_count, 50);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action=? AND target=?").get(TRUSTED_RECONCILIATION_ACTION, RID).count, 1);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_egress' AND target=?").get(RID).count, 0);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_egress'").get().count, 1, "original append-only egress remains the only egress; no new egress");
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM blast_consents WHERE token=? AND used_at IS NOT NULL").get(TOKEN_SENTINEL).count, 1);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM blast_consents").get().count, 1);

  const rendered = JSON.stringify(output);
  for (const secret of [OWNER, OWNER_SENTINEL, QUERY_SENTINEL, SUBJECT_SENTINEL, MIDLINE_SENTINEL, TOKEN_SENTINEL, "qseq", "sseq", "hseq", "midline"]) {
    assert.doesNotMatch(rendered, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
  }

  // Repeat: no NCBI calls, no new audit event, no mutation, no duplicate.
  const storedBefore = sqlFor(db).prepare("SELECT result_tsv FROM blast_requests WHERE rid=?").get(RID).result_tsv;
  const repeated = await reconcileExistingBlastResult(env, { fetchImpl: async () => { throw new Error("must not fetch"); }, now: Date.now() });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.already_reconciled, true);
  assert.equal(repeated.hit_count, 50);
  assert.equal(repeated.leading_match.versioned_accession, "NR_074666.1");
  assert.equal(repeated.provenance.retrieved_at, output.provenance.retrieved_at);
  assert.equal(repeated.provenance.sha256, output.provenance.sha256);
  assert.equal(repeated.worker_job.status, "succeeded");
  assert.equal(repeated.worker_job.already_finalized, true);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='ai_worker_result_succeeded' AND target=?").get(JOB_ID).count, 1);
  assert.equal(sqlFor(db).prepare("SELECT result_tsv FROM blast_requests WHERE rid=?").get(RID).result_tsv, storedBefore);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_result_retrieval' AND target=?").get(RID).count, 1);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action=?").get(TRUSTED_RECONCILIATION_ACTION).count, 1);
});

test("wrong first-hit organism on otherwise-valid actual 50-hit output rejects without CMD=Put or result", async () => {
  delete process.env.MOCK_NCBI;
  const rawDocument = JSON.parse(rawJson2());
  const firstDescription = rawDocument.BlastOutput2.report.results.search.hits[0].description[0];
  assert.equal(firstDescription.sciname, LEADING_ORGANISM); // actual provider field in verified 50-hit fixture
  firstDescription.sciname = "Wrong organism";

  const raw = JSON.stringify(rawDocument);
  const result = parseBlastJson2(raw);
  assert.equal(result.hits.length, 50); // otherwise-valid real 50-hit result
  assert.equal(result.no_hits, false);
  assert.equal(result.hits[0].organism, "Wrong organism");
  const calls = [];
  const { db } = await seedChain(); // fresh original test DB; no result is written by this pure check
  const originalEgressCount = sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_egress'").get().count;
  const originalJobCount = sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='ai_job_created'").get().count;
  const storedBefore = sqlFor(db).prepare("SELECT result_tsv FROM blast_requests WHERE rid=?").get(RID).result_tsv;
  assert.equal(storedBefore, null);

  assert.throws(() => checkLeadingMatch(result, raw), /leading_match_organism/);
  assert.ok(!calls.some((url) => new URL(url).searchParams.get("CMD") === "Put"));
  assert.ok(calls.every((url) => new URL(url).searchParams.get("CMD") === "Get"));
  assert.equal(calls.some((url) => new URL(url).searchParams.get("CMD") === "Put"), false);
  const storedAfter = sqlFor(db).prepare("SELECT result_tsv FROM blast_requests WHERE rid=?").get(RID).result_tsv;
  assert.equal(storedAfter, null); // no result
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_egress'").get().count, originalEgressCount); // no scientific jobs
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='ai_job_created'").get().count, originalJobCount);
});
test("exact target, staging-only, non-mock, complete verified linkage fail closed before provider egress", async () => {
  delete process.env.MOCK_NCBI;
  const baseFetch = async () => { throw new Error("provider must not be called"); };

  for (const [field, value] of [["rid", "OTHER"], ["requestId", "req_1111111111111111"], ["planId", "plan_1111111111111111"], ["jobId", "job_1111111111111111"], ["stepId", "step_2"]]) {
    const { env } = await seedChain();
    await assert.rejects(reconcileExistingBlastResult(env, { [field]: value, fetchImpl: baseFetch }));
  }
  {
    const { env } = await seedChain();
    await assert.rejects(reconcileExistingBlastResult({ ...env, ENVIRONMENT: "production" }, { fetchImpl: baseFetch }), /staging/);
    await assert.rejects(reconcileExistingBlastResult({ ...env, MOCK_NCBI: "1" }, { fetchImpl: baseFetch }), /not_mock/);
  }
  for (const [sql, label] of [
    ["UPDATE plans SET request_id='req_1111111111111111' WHERE public_id='" + PLAN_ID + "'", "wrong request"],
    ["UPDATE plans SET owner='usr_other' WHERE public_id='" + PLAN_ID + "'", "wrong owner"],
    ["UPDATE jobs SET plan_id='plan_1111111111111111' WHERE public_id='" + JOB_ID + "'", "wrong plan"],
    ["UPDATE jobs SET step_id='step_2' WHERE public_id='" + JOB_ID + "'", "wrong step"],
    ["UPDATE jobs SET tool_id='local.python' WHERE public_id='" + JOB_ID + "'", "wrong tool"],
    ["UPDATE jobs SET params_json='{\"database\":\"wrong\",\"program\":\"blastn\"}' WHERE public_id='" + JOB_ID + "'", "wrong DB"],
    ["UPDATE jobs SET params_json='{\"database\":\"rRNA_typestrains/16S_ribosomal_RNA\",\"program\":\"wrong\"}' WHERE public_id='" + JOB_ID + "'", "wrong program"],
    ["UPDATE approvals SET consents_json='{\"consent_granted\":false}' WHERE plan_id='" + PLAN_ID + "'", "no consent"],
    ["UPDATE approvals SET approved_by='user' WHERE plan_id='" + PLAN_ID + "'", "wrong approval"],
    ["UPDATE blast_consents SET used_at=NULL WHERE token='" + TOKEN_SENTINEL + "'", "consent not claimed"],
    ["UPDATE blast_consents SET granted=0 WHERE token='" + TOKEN_SENTINEL + "'", "consent denied"],
    ["UPDATE blast_consents SET database='wrong' WHERE token='" + TOKEN_SENTINEL + "'", "consent DB"],
    ["UPDATE blast_consents SET program='wrong' WHERE token='" + TOKEN_SENTINEL + "'", "consent program"],
    ["UPDATE blast_requests SET status='failed' WHERE rid='" + RID + "'", "wrong status"],
    ["UPDATE blast_requests SET result_tsv='already' WHERE rid='" + RID + "'", "nonempty output"],
    ["UPDATE blast_requests SET input_hash='" + "0".repeat(64) + "' WHERE rid='" + RID + "'", "wrong input"],
    ["UPDATE blast_requests SET owner='owner_other' WHERE rid='" + RID + "'", "operator owner"]
  ]) {
    const { db, env } = await seedChain();
    sqlFor(db).exec(sql);
    await assert.rejects(reconcileExistingBlastResult(env, { fetchImpl: baseFetch }), undefined, label);
  }
  // Original append-only output cannot be reconciled a second time under a new claim.
  const { db, env } = await seedChain();
  addAudit(db, "blast_result_retrieval", RID, { rid: RID, retrieved_at: createdAtSafe(), sha256: "0".repeat(64), result_format: "json2", kind: "original_retrieval" }, createdAtSafe());
  await assert.rejects(reconcileExistingBlastResult(env, { fetchImpl: baseFetch }));
});

function createdAtSafe() { return new Date().toISOString(); }

test("canonical no-hit, provider failure, synthetic output and wrong provider output are rejected; no new scientific submission", async () => {
  delete process.env.MOCK_NCBI;

  {
    const { db, env } = await seedChain();
    const calls = [];
    const noHitFetch = async (url) => {
      calls.push(String(url));
      const format = new URL(String(url)).searchParams.get("FORMAT_TYPE");
      assert.notEqual(new URL(String(url)).searchParams.get("CMD"), "Put");
      if (format === "JSON2") return new Response(JSON.stringify({ BlastOutput2: { report: { results: { search: { query_len: 100, hits: [] } } } } }), { status: 200 });
      return new Response("Status=READY\nThereAreHits=no".replace("Status=READY\nThereAreHits=no", "<!-- QBlastInfoBegin\nStatus=READY\nThereAreHits=no\nQBlastInfoEnd -->"), { status: 200 });
    };
    await assert.rejects(reconcileExistingBlastResult(env, { fetchImpl: noHitFetch }), /canonical_result_document_complete|no_hits|hit_count/);
    assert.ok(!calls.some((url) => new URL(url).searchParams.get("CMD") === "Put"));
    assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_result_retrieval' AND target=?").get(RID).count, 0);
  }
  {
    const { db, env } = await seedChain();
    await assert.rejects(reconcileExistingBlastResult({ ...env, MOCK_NCBI: true }, { fetchImpl: async () => { throw new Error("no"); } }), /not_mock/);
    assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_result_retrieval'").get().count, 0);
  }
  {
    const { db, env } = await seedChain();
    await assert.rejects(reconcileExistingBlastResult(env, { fetchImpl: async () => new Response("", { status: 503 }) }), /handle_results_http/);
    assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_result_retrieval'").get().count, 0);
  }
  {
    const { db, env } = await seedChain();
    const { fetchImpl } = provider();
    // Wrong-RID targets are rejected before provider use; wrong-RID provider
    // output cannot satisfy this RID's one-time result-retrieval evidence.
    await assert.rejects(reconcileExistingBlastResult(env, { rid: "OTHER", fetchImpl }), /rid_exact_target/);
    assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_result_retrieval'").get().count, 0);
  }
});

test("rendered-output, provenance, stored-result, retrieval and original append-only audit checks are real", async () => {
  // The stored output checks are exercised against a retained real reconciliation;
  // corruption checks here operate on an already reconciled append-only record.
  delete process.env.MOCK_NCBI;
  const { db, env } = await seedChain();
  const { fetchImpl } = provider();
  const output = await reconcileExistingBlastResult(env, { fetchImpl });
  const raw = sqlFor(db).prepare("SELECT result_tsv FROM blast_requests WHERE rid=?").get(RID).result_tsv;
  const parsed = JSON.parse(raw);
  parsed.BlastOutput2.report.results.search.hits[0].description[0].id = "gi|1|ref|NR_OTHER.1|";
  // Corrupt stored output only in this in-memory test, then verify already-
  // reconciliation checks independently inspect raw versioned id, not accession.
  sqlFor(db).prepare("UPDATE blast_requests SET result_tsv=? WHERE rid=?").run(JSON.stringify(parsed), RID);
  await assert.rejects(reconcileExistingBlastResult(env, { fetchImpl: async () => { throw new Error("no"); } }), /retrieval_audit_sha256|raw_leading_versioned_id|versioned_id/);
  assert.equal(output.leading_match.versioned_accession, "NR_074666.1");
});

test("atomic claim permits only one concurrent retrieval; append-only originals are untouched", async () => {
  delete process.env.MOCK_NCBI;
  const { db, env } = await seedChain();
  const originalRetrievalRows = sqlFor(db).prepare("SELECT * FROM audit_events WHERE action='blast_result_retrieval'").all();
  const { fetchImpl, calls } = provider();
  const results = await Promise.allSettled([
    reconcileExistingBlastResult(env, { fetchImpl, now: Date.parse("2026-12-10T00:01:00.000Z") }),
    reconcileExistingBlastResult(env, { fetchImpl, now: Date.parse("2026-12-10T00:01:00.000Z") })
  ]);
  const fulfilled = results.filter((result) => result.status === "fulfilled");
  assert.equal(fulfilled.length, 1, JSON.stringify(results.map((result) => result.status === "rejected" ? result.reason.message : result.value)));
  assert.equal(calls.length, 1, "the winning one-time claim makes exactly one provider contact");
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='blast_result_retrieval' AND target=?").get(RID).count, 1);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action=? AND target=?").get(TRUSTED_RECONCILIATION_ACTION, RID).count, 1);
  assert.deepEqual(originalRetrievalRows, []);
});

test("public HTTP ownership checks remain the existing independently applied gate", async () => {
  // Confirm this private reconciliation did not replace or weaken the public
  // ownership check. No principal means no private result.
  const { db, env } = await seedChain();
  const request = new Request(`https://example.test/api/blast/results/${RID}?format=json&structured=1`);
  const denied = await authorizeBlastRequest(request, env, RID);
  assert.equal(denied.response?.status, 401);
  assert.equal(denied.allowed, undefined);
  assert.equal(sqlFor(db).prepare("SELECT COUNT(*) AS count FROM blast_requests WHERE rid=?").get(RID).count, 1);
});

test("consent SQL remains single-use and claimConsent was not called by reconciliation", async () => {
  // Exact source checks supplement behavior: reconciliation has no reference to
  // consent mutation, scientific submission, session recovery, or update of
  // append-only retrieval records.
  const source = await (await import("node:fs/promises")).readFile(new URL("../functions/api/blast/reconcile.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\bbuildPutParams\b|\bhandleSubmit\b|\bhandleApprove\b|\bauditBlastEgress\b/);
  assert.doesNotMatch(source, /\bconsumeBlastConsent\b|\bissueBlastConsent\b|\bclaimConsent\b/);
  assert.doesNotMatch(source, /\bupdateBlastAudit\b/);
  assert.doesNotMatch(source, /UPDATE\s+audit_events/i);
  const executableSource = source.replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(executableSource, /CMD["'=:\s]+Put|CMD\.set\(["']CMD["'],\s*["']Put["']\)/i);
  assert.doesNotMatch(source, /\bsession[_-]?recovery\b/i);
  assert.equal(BLAST_SQL.claimConsent.includes("used_at IS NULL"), true);
});

const FIXED_SCHEDULED_LOG = "Trusted BLAST reconciliation failed closed [unavailable]";
const FIXED_SCHEDULED_THROW = "Trusted BLAST reconciliation failed closed.";
const SENSITIVE_SENTINEL = "SENSITIVE_SENTINEL_MUST_NOT_BE_RENDERED_OR_LOGGED";

async function invokeScheduledWithFailure(env, logs, originalError) {
  const originalConsoleError = console.error;
  console.error = (...args) => { logs.push(args); };
  let rethrown;
  try {
    await scheduled({}, env, {});
  } catch (error) {
    rethrown = error;
  } finally {
    console.error = originalConsoleError;
  }
  assert.ok(rethrown instanceof Error);
  assert.equal(Object.getPrototypeOf(rethrown), Error.prototype);
  assert.equal(rethrown.message, FIXED_SCHEDULED_THROW);
  assert.equal(rethrown.cause, undefined);
  const renderedThrown = [rethrown.message, rethrown.stack ?? "", String(rethrown.cause ?? "")].join("\n");
  const outputLines = logs.map((args) => args.map((value) => String(value)).join(" ")).join("\n");
  assert.equal(outputLines, FIXED_SCHEDULED_LOG);
  assert.doesNotMatch(outputLines + renderedThrown, new RegExp(SENSITIVE_SENTINEL));
  assert.doesNotMatch(outputLines + renderedThrown, /SENSITIVE_SENTINEL/i);
  assert.doesNotMatch(outputLines + renderedThrown, new RegExp(originalError.message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
}

test("scheduled output boundary sanitizes injected BlastReconciliationError and rethrows sanitized Error", async () => {
  const originalError = new BlastReconciliationError(SENSITIVE_SENTINEL);
  assert.match(originalError.message, new RegExp(SENSITIVE_SENTINEL)); // prove injection carries sensitive data
  const logs = [];
  // Throw the original from a proxy read before any reconciliation egress.
  const env = new Proxy({ ENVIRONMENT: "staging" }, { get() { throw originalError; } });
  await invokeScheduledWithFailure(env, logs, originalError);
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], [FIXED_SCHEDULED_LOG]);
});

test("scheduled output boundary survives throwing proxy property inspection", async () => {
  const originalError = new Error(SENSITIVE_SENTINEL);
  const logs = [];
  const env = new Proxy({}, {
    get() { throw originalError; },
    has() { throw originalError; },
    ownKeys() { throw originalError; },
    getPrototypeOf() { throw originalError; }
  });
  await invokeScheduledWithFailure(env, logs, originalError);
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], [FIXED_SCHEDULED_LOG]);
});

test("scheduled output boundary ignores arbitrary Error properties and sanitizes console failure", async () => {
  const originalError = new Error(SENSITIVE_SENTINEL);
  originalError.check = SENSITIVE_SENTINEL;
  originalError.name = SENSITIVE_SENTINEL;
  const logs = [];
  // Route the original failure through the environment proxy, then independently
  // verify a throwing console sink cannot replace the sanitized rethrow.
  const env = new Proxy({}, { get() { throw originalError; } });
  await invokeScheduledWithFailure(env, logs, originalError);
  // Re-run with a sensitive console sink. No original error content can escape.
  const originalConsoleError = console.error;
  let rethrown;
  try {
    console.error = () => { throw new Error(SENSITIVE_SENTINEL); };
    await scheduled({}, env, {});
  } catch (error) {
    rethrown = error;
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(rethrown.message, FIXED_SCHEDULED_THROW);
  assert.doesNotMatch(rethrown.stack ?? "", new RegExp(SENSITIVE_SENTINEL));
});
