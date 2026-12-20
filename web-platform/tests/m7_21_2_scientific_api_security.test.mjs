// M7.21.2 — complete scientific API authorization audit tests.
//
// Every identity is a real Better Auth session (in-memory SQLite) or the
// independently derived operator token. Every D1 call is recorded by a labelled
// fake; every outbound attempt is recorded and either throws
// OUTBOUND_FETCH_FORBIDDEN or is answered by an explicitly labelled OFFLINE
// stub. No provider is contacted and no credential is printed.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import { createFetch } from "../worker.js";
import { createAuth } from "../functions/api/auth/config.js";
import { humanSession } from "./helpers/human-session.js";
import { operatorOwner } from "../functions/api/auth/_lib.js";
import { SQL, SQL_META } from "../functions/api/ai/_lib.js";
import { Sha256Stream } from "../storage/sha256.js";
import {
  authorizeRunAccess, demoReadOnly, guardRunRequest
} from "../functions/api/ai/run_ownership.js";
import { PROVIDER_SQL } from "../functions/api/providers/_lib.js";
import {
  GALAXY_ARTIFACT_SQL, GALAXY_ARTIFACT_SQL_META
} from "../storage/galaxy-artifacts.js";
import { onRequest as onPhyloRun } from "../functions/api/ai/workflows/phylo/run.js";
import { onRequest as onPhyloTool } from "../functions/api/ai/workflows/phylo/tool.js";
import { createGovernor } from "../providers/common/governor.js";
import { createMemoryStorage } from "../providers/common/contract.js";
import { onChat } from "../functions/api/assistant/index.js";

const ORIGIN = "https://m7212-security.test";
const OPERATOR_TOKEN = "m7212-operator-token-never-a-human";
const SENTINEL = Object.freeze({
  protein: "M7212_PRIVATE_SENTINEL",
  fasta: "M7212_PRIVATE_FASTA_SENTINEL",
  phylo: "M7212_PHYLO_PRIVATE_SENTINEL"
});
const ORG_GALAXY = "galaxy.example.invalid";

// Identifiers are unmistakably synthetic and conform to the public-id grammar
// (exactly 16 lowercase hex characters after the prefix).
const hex16 = (digit) => digit.repeat(16);
const PROJ_A = `proj_${hex16("a")}`;
const PROJ_B = `proj_${hex16("b")}`;
const PROJ_OP = `proj_${hex16("c")}`;
const DS_A = `ds_${hex16("a")}`;
const DS_B = `ds_${hex16("b")}`;
const DS_OP = `ds_${hex16("c")}`;
const REQ_A = `req_${hex16("a")}`;
const REQ_B = `req_${hex16("b")}`;
const PLAN_A = `plan_${hex16("a")}`;
const PLAN_B = `plan_${hex16("b")}`;
const JOB_A = `job_${hex16("a")}`;
const JOB_B = `job_${hex16("b")}`;
const PROVIDER_JOB_A = `pjob_${hex16("a")}`;
const PROVIDER_JOB_B = `pjob_${hex16("b")}`;
const PROVIDER_JOB_OP = `pjob_${hex16("c")}`;
const PROVIDER_JOB_OFF = `pjob_${hex16("d")}`;
const CONSENT_A = `pcon_${hex16("a")}`;
const ART_A = `art_${hex16("a")}`;
const ART_B = `art_${hex16("b")}`;
const ART_OP = `art_${hex16("c")}`;
const DEMO_RUN = "job_a8817e35d7534d98";

const PROTEIN_FASTA = readFileSync(new URL("./fixtures/m7_13_protein/P04637.fasta", import.meta.url), "utf8");
const PROTEIN_MATCHES = JSON.parse(readFileSync(new URL("./fixtures/m7_13_protein/matches-P04637.json", import.meta.url), "utf8"));
const PROTEIN_UNIPROT = JSON.parse(readFileSync(new URL("./fixtures/m7_13_protein/uniprot-P04637.json", import.meta.url), "utf8"));
const PROTEIN_INTERPRO = JSON.parse(readFileSync(new URL("./fixtures/m7_13_protein/interpro-protein-P04637.json", import.meta.url), "utf8"));
const PHYLO_INPUT = ">taxon_a\nACGTACGTACG\n>taxon_b\nACGTACGTTCG\n>taxon_c\nACGTTCGTACG\n";
const PHYLO_INPUT_SHA256 = new Sha256Stream().update(new TextEncoder().encode(PHYLO_INPUT)).digestHex();
const PHYLO_ALIGNMENT = readFileSync(new URL("./fixtures/m7_11_phylo/mafft_output.fasta", import.meta.url), "utf8");
const PHYLO_TREE = "(taxon_a:0.1,(taxon_b:0.2,taxon_c:0.3)95/87:0.4);\n";
const GALAXY_FIXTURE = JSON.parse(readFileSync(
  new URL("./fixtures/providers/galaxy/m7_2_galaxy_artifacts_datasets.json", import.meta.url), "utf8"));

function iso() { return "2026-11-30T00:00:00.000Z"; }
function future() { return new Date(Date.now() + 60 * 60 * 1000).toISOString(); }
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// ------------------------------------------------------------- recording D1

const META = {
  ...SQL_META,
  ...GALAXY_ARTIFACT_SQL_META,
  [PROVIDER_SQL.getProviderJob]: { op: "select", table: "provider_jobs", where: ["public_id"] },
  [PROVIDER_SQL.updateProviderJob]: { op: "update", table: "provider_jobs", where: ["public_id"],
    assignments: { status: 0, finished_at: 1, detail_json: 2 } },
  [PROVIDER_SQL.getDatasetByPublicId]: { op: "select", table: "datasets", where: ["public_id"] },
  [PROVIDER_SQL.getDatasetOwnership]: { op: "select", table: "datasets", where: ["public_id"] },
  [PROVIDER_SQL.getProjectByPublicId]: { op: "select", table: "projects", where: ["public_id"] },
  [PROVIDER_SQL.getConsentRecord]: { op: "select", table: "provider_consents", where: ["public_id"] }
};
const UNIQUE_PAIRS = { jobs: ["plan_id", "step_id"], approvals: ["plan_id", "step_id"] };

/** Labelled D1 fake: records every statement; can be switched to a fault mode. */
function createRecordingD1(initialTables = {}) {
  const state = { tables: {}, calls: [] };
  for (const [table, rows] of Object.entries(initialTables)) {
    state.tables[table] = rows.map((row) => ({ ...row }));
  }
  const ensure = (table) => (state.tables[table] ??= []);
  const matches = (row, columns, values) => columns.every((column, index) => row[column] === values[index]);
  const db = {
    __fault: false,
    prepare(sql) {
      if (db.__fault) throw new Error("LABELLED_D1_FAULT");
      const meta = META[sql];
      if (!meta) throw new Error(`Unexpected SQL: ${sql}`);
      const statement = {
        sql, values: [],
        bind(...values) { statement.values = values; return statement; },
        async run() {
          state.calls.push({ sql, kind: "run", values: [...statement.values] });
          const rows = ensure(meta.table);
          if (meta.op === "insert") {
            const pair = UNIQUE_PAIRS[meta.table];
            if (pair) {
              const values = pair.map((column) => statement.values[meta.columns.indexOf(column)]);
              if (rows.some((existing) => matches(existing, pair, values))) {
                throw new Error(`UNIQUE constraint failed: ${meta.table}`);
              }
            }
            const row = {};
            meta.columns.forEach((column, index) => { row[column] = statement.values[index] ?? null; });
            rows.push(row);
            return { success: true, meta: { changes: 1 } };
          }
          if (meta.op === "update" || meta.op === "claim") {
            const whereValues = statement.values.slice(-meta.where.length);
            const found = rows.filter((row) => matches(row, meta.where, whereValues));
            for (const row of found) {
              for (const [column, index] of Object.entries(meta.assignments)) row[column] = statement.values[index];
            }
            return { success: true, meta: { changes: found.length } };
          }
          throw new Error(`Unexpected run SQL: ${sql}`);
        },
        async all() {
          state.calls.push({ sql, kind: "all", values: [...statement.values] });
          if (sql === GALAXY_ARTIFACT_SQL.listArtifactsForOwner) {
            // Mimic the real D1 JOIN: owner predicates are evaluated BEFORE
            // ORDER/LIMIT, and a referenced project must exist and match too.
            const [expectedOwner, , rawLimit] = statement.values;
            const dataSets = ensure("datasets");
            const projects = ensure("projects");
            let owned = ensure("galaxy_artifacts").filter((row) => {
              if (row.deleted_at) return false;
              const dataset = dataSets.find((item) => item.public_id === row.dataset_id);
              if (!dataset || dataset.owner !== expectedOwner) return false;
              if (dataset.project_id) {
                const project = projects.find((item) => item.public_id === dataset.project_id);
                if (!project || project.owner !== expectedOwner) return false;
              }
              return true;
            });
            owned = [...owned].sort((left, right) =>
              String(right.created_at).localeCompare(String(left.created_at))).slice(0, Number(rawLimit));
            return { success: true, results: owned.map((row) => ({ ...row })) };
          }
          if (meta.op !== "select") throw new Error(`Unexpected all SQL: ${sql}`);
          let rows = ensure(meta.table).filter((row) => matches(row, meta.where, statement.values));
          if (meta.orderBy) rows = [...rows].sort((a, b) => String(a[meta.orderBy]).localeCompare(String(b[meta.orderBy])));
          if (meta.limit) rows = rows.slice(0, statement.values[statement.values.length - 1]);
          return { success: true, results: rows.map((row) => ({ ...row })) };
        }
      };
      return statement;
    }
  };
  return { db, state };
}

// ------------------------------------------------------- recording fetch fakes

function outboundRecorder(responder = null) {
  const records = [];
  const fetchImpl = async (...args) => {
    records.push(args);
    if (responder) return responder(...args);
    throw new Error("OUTBOUND_FETCH_FORBIDDEN");
  };
  return { records, fetchImpl };
}

function proteinResponder(...args) {
  const url = String(args[0]);
  if (url.includes("rest.uniprot.org")) return json(PROTEIN_UNIPROT);
  if (url.includes("interpro/api/protein")) return json(PROTEIN_INTERPRO);
  if (url.includes("/matches/api/matches/")) return json(PROTEIN_MATCHES);
  if (url.includes("/entry/interpro/IPR")) return json({ metadata: { go_terms: [] } });
  return json({ error: "OFFLINE_STUB_NOT_FOUND" }, 404);
}

/** OFFLINE Galaxy stub used only for the authorised execution happy path. */
function galaxyStub(record) {
  const historyId = "history-m7212";
  // Galaxy HDA identifiers are 32 lowercase hex characters; the tool-schema
  // payload builder enforces that grammar.
  const inputHda = "aaaaaaaa1111bbbb2222cccc3333dddd";
  const mafftHda = "bbbbbbbb1111cccc2222dddd3333eeee";
  const treeHda = "cccccccc1111dddd2222eeee3333ffff";
  const reportHda = "dddddddd1111eeee2222ffff3333aaaa";
  const mafftId = "toolshed.g2.bx.psu.edu/repos/rnateam/mafft/rbc_mafft/7.526+galaxy2";
  const iqtreeId = "toolshed.g2.bx.psu.edu/repos/iuc/iqtree/iqtree/3.1.4+galaxy1";
  const toolList = [
    { id: mafftId, name: "MAFFT", description: "Multiple alignment program for amino acid or nucleotide sequences",
      version: "7.526+galaxy2", model_class: "Tool", available: true },
    { id: iqtreeId, name: "IQ-TREE", description: "Phylogenomic / evolutionary tree construction from multiple sequences",
      version: "3.1.4+galaxy1", model_class: "Tool", available: true }
  ];
  const schema = (id) => ({ tool_id: id, inputs: [{ model_class: "Section", name: "general_options", inputs: [
    { model_class: "DataToolParameter", name: "s", optional: false, extensions: ["fasta"] }
  ] }] });
  const texts = new Map([
    [inputHda, PHYLO_INPUT], [mafftHda, PHYLO_ALIGNMENT],
    [treeHda, PHYLO_TREE], [reportHda, "IQ-TREE summary\n"]
  ]);
  let phase = 0;
  const contents = () => {
    const items = [{ id: inputHda, name: "phylo.fasta", extension: "fasta", state: "ok",
      history_id: historyId, deleted: false, size: PHYLO_INPUT.length }];
    if (phase >= 1) items.push({ id: mafftHda, name: "MAFFT on data 1", extension: "fasta", state: "ok",
      history_id: historyId, deleted: false, size: PHYLO_ALIGNMENT.length });
    if (phase >= 2) {
      items.push({ id: treeHda, name: "IQ-TREE treefile on data 2", extension: "nwk", state: "ok",
        history_id: historyId, deleted: false, size: PHYLO_TREE.length });
      items.push({ id: reportHda, name: "IQ-TREE on data 2", extension: "iqtree", state: "ok",
        history_id: historyId, deleted: false, size: 16 });
    }
    return items;
  };
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = String(init.method ?? "GET").toUpperCase();
    record.push({ url, method, label: "OFFLINE_GALAXY_STUB" });
    if (method === "GET" && (url.includes("/api/tools?") || url.endsWith("/api/tools"))) return json(toolList);
    if (url.includes("/api/workflows")) return json([]);
    if (url.includes("/api/histories") && method === "POST") return json({ id: historyId });
    if (url.includes("/api/tools/fetch")) {
      return json({ outputs: [{ id: inputHda, history_id: historyId }], jobs: [{ id: "1111111111111111" }] });
    }
    if (url.includes("io_details=true")) {
      return json(schema(decodeURIComponent(url).includes("iqtree") ? iqtreeId : mafftId));
    }
    if (url.includes("/api/tools") && method === "POST") {
      const body = JSON.parse(init.body ?? "{}");
      const toolId = String(body?.tool_id ?? "");
      if (toolId.includes("mafft")) phase = Math.max(phase, 1);
      if (toolId.includes("iqtree")) phase = Math.max(phase, 2);
      return json({ outputs: toolId.includes("iqtree") ? [{ id: treeHda }, { id: reportHda }] : [{ id: mafftHda }],
        jobs: [{ id: toolId.includes("iqtree") ? "2222222222222222" : "3333333333333333" }] });
    }
    if (url.includes("/api/histories/") && url.includes("/contents")) return json(contents());
    if (url.includes("/api/jobs/")) {
      return json({ id: url.slice(url.lastIndexOf("/") + 1), state: "ok", history_id: historyId });
    }
    if (url.includes("/get_content_as_text")) {
      const id = decodeURIComponent(url.slice(url.lastIndexOf("/datasets/") + 10).split("/")[0]);
      const content = texts.get(id);
      return content === undefined ? json({ error: "not_found" }, 404) : json({ item_data: content, truncated: false });
    }
    if (url.includes("/api/datasets/")) {
      return json({ id: inputHda, history_id: historyId, state: "ok", extension: "fasta" });
    }
    return json({ error: "OFFLINE_STUB_NOT_FOUND" }, 404);
  };
  return { fetchImpl, record };
}

/** OFFLINE provider adapter responses for the job status/artifact/cancel reads. */
function providerStub(record) {
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    record.push({ url, method: String(init.method ?? "GET"), label: "OFFLINE_PROVIDER_STUB" });
    if (url.includes("/api/jobs/") && url.endsWith("/cancel")) return json({ ok: true, state: "cancelled" });
    if (url.includes("/api/jobs/")) return json({ id: url.slice(url.lastIndexOf("/") + 1),
      state: "ok", history_id: "history-m7212" });
    if (url.includes("/api/histories/") && url.includes("/contents")) return json([]);
    return json({});
  };
  return { fetchImpl, record };
}

// ----------------------------------------------------------------- fixtures

function seedScientific(ownerA, ownerB, operator) {
  const sha = "f".repeat(64);
  const project = (id, owner) => ({ public_id: id, name: "synthetic", owner, description: null,
    scientific_objective: null, status: "active", settings_json: "{}", created_at: iso(), updated_at: iso() });
  const dataset = (id, projectId, owner, fasta = `>synthetic\nACGT${SENTINEL.fasta}\n`) => ({
    public_id: id, project_id: projectId, owner, filename: "synthetic.fasta", sha256: sha,
    size_bytes: 16, mime: "text/plain", storage_ref: null, fasta_text: fasta, created_at: iso(), is_demo: 0
  });
  const request = (id, projectId, datasetId) => ({ public_id: id, project_id: projectId, dataset_id: datasetId,
    raw_text: "synthetic", inferred_intent: "protein", confidence: 1, created_at: iso() });
  const plan = (id, requestId) => ({ public_id: id, request_id: requestId, version: 1,
    plan_json: JSON.stringify({ workflow_type: "synthetic", steps: [] }), created_at: iso() });
  const job = (id, planId, datasetId) => ({ public_id: id, plan_id: planId, step_id: "synthetic_step",
    status: "succeeded", tool_id: "protein.run", params_json: "{}",
    inputs_json: JSON.stringify({ dataset_id: datasetId }), consent_json: "{}", backend: "worker",
    agent_id: "worker", attempts: 1, timeout_s: 120, execution_mode: "real",
    created_at: iso(), started_at: iso(), finished_at: iso() });
  const proteinRun = (id, providerJobId) => ({
    public_id: id, md5: "A".repeat(32), route: "precomputed", provider_job_id: providerJobId,
    state: "succeeded", result_json: JSON.stringify({ run_id: id, status: "succeeded",
      route_label: "precomputed_reference_annotation", synthetic_marker: SENTINEL.protein,
      proteins: [{ id: "synthetic_protein", md5: "A".repeat(32), annotation: { features: [
        { source: "synthetic", feature_type: "domain", score: null, evalue: null, category: null,
          signature: { accession: "IPR000001", description: SENTINEL.protein },
          entry: { accession: "IPR000001" }, locations: [{ start: 1, end: 4 }] }
      ] } }] }),
    created_at: iso(), completed_at: iso()
  });
  const pjob = (id, owner, provider, providerJobId) => ({ public_id: id, provider, tool_id: "synthetic",
    operation: "submit_job", status: "queued", provider_job_id: providerJobId, reservation_id: "rsv_m7212",
    dataset_id: DS_A, input_hash: sha, byte_count: 16, consent_id: CONSENT_A, transfer_id: "xfer_m7212",
    params_json: "{}", created_at: iso(), finished_at: null, owner });
  const artifact = (id, datasetId, sha256) => ({ public_id: id, dataset_id: datasetId,
    galaxy_dataset_id: GALAXY_FIXTURE.input_dataset.id, job_id: GALAXY_FIXTURE.job_id,
    history_id: GALAXY_FIXTURE.history_id, filename: "artifact-input.fasta", ext: "fasta",
    direction: "input", sha256, bytes: Buffer.byteLength(GALAXY_FIXTURE.content), project_id: null,
    created_at: iso(), deleted_at: null });
  const contentHash = new Sha256Stream()
    .update(new TextEncoder().encode(GALAXY_FIXTURE.content)).digestHex();

  return {
    projects: [project(PROJ_A, ownerA), project(PROJ_B, ownerB), project(PROJ_OP, operator)],
    datasets: [dataset(DS_A, PROJ_A, ownerA), dataset(DS_B, PROJ_B, ownerB), dataset(DS_OP, PROJ_OP, operator)],
    ai_requests: [request(REQ_A, PROJ_A, DS_A), request(REQ_B, PROJ_B, DS_B)],
    plans: [plan(PLAN_A, REQ_A), plan(PLAN_B, REQ_B)],
    jobs: [job(JOB_A, PLAN_A, DS_A), job(JOB_B, PLAN_B, DS_B)],
    protein_runs: [proteinRun(JOB_A, "iprscan6-a111"), proteinRun(JOB_B, "iprscan6-b222")],
    provider_jobs: [pjob(PROVIDER_JOB_A, ownerA, "galaxy", "galaxy-job-a"),
      pjob(PROVIDER_JOB_B, ownerB, "galaxy", "galaxy-job-b"),
      pjob(PROVIDER_JOB_OP, operator, "galaxy", "galaxy-job-op"),
      pjob(PROVIDER_JOB_OFF, ownerA, "smartsbio", "smarts-job-off")],
    provider_consents: [{ public_id: CONSENT_A, dataset_id: DS_A, provider: "galaxy",
      destination: "galaxy", scope_json: "{}", granted: 1, created_at: iso(), expires_at: future(),
      used_at: null, owner: ownerA, dataset_sha256: sha, operation: "submit_job", transfer_scope: null }],
    galaxy_artifacts: [artifact(ART_A, DS_A, contentHash), artifact(ART_B, DS_B, contentHash),
      artifact(ART_OP, DS_OP, contentHash)],
    microbiome_run_ownership: [{ run_id: DEMO_RUN, owner: null, project_id: null, is_demo: 1 }]
  };
}

async function signUpHuman(env, label) {
  const auth = createAuth(env, { baseURL: ORIGIN });
  const email = `${label}-${randomBytes(6).toString("hex")}@example.invalid`;
  const response = await auth.handler(new Request(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ name: label, email, password: `Pw!${randomBytes(16).toString("hex")}` })
  }));
  assert.equal(response.status, 200, await response.text());
  const cookie = String(response.headers.get("set-cookie") ?? "").split(";")[0];
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
  assert.ok(session?.user?.id);
  return { cookie, owner: `usr_${session.user.id}`, userId: String(session.user.id) };
}

async function setup(responder = null) {
  const { records, fetchImpl } = outboundRecorder(responder);
  const env = {
    BLAST_DB: {}, AI_AGENT_TOKEN: OPERATOR_TOKEN, FETCH_IMPL: fetchImpl,
    AUTH_ENABLED: "true", BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    GALAXY_ENABLED: "true", SMARTSBIO_ENABLED: "false", NINEROUTER_ENABLED: "false",
    GALAXY_BASE_URL: `https://${ORG_GALAXY}`, GALAXY_API_KEY: "offline-key-never-real",
    AI_EXECUTION_MODE: "real"
  };
  const sessionA = await humanSession(env, { origin: ORIGIN, label: "m7212-owner-a" });
  const sessionB = await signUpHuman(env, "m7212-owner-b");
  const operator = await operatorOwner(OPERATOR_TOKEN);
  assert.notEqual(sessionA.owner, sessionB.owner);
  const seed = seedScientific(sessionA.owner, sessionB.owner, operator);
  const { db, state } = createRecordingD1(seed);
  env.AI_DB = db;
  const envB = { ...env, AI_DB: db, BLAST_DB: env.BLAST_DB,
    AUTH_ENABLED: env.AUTH_ENABLED, BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET };
  return { env, envB, db, state, sessionA, sessionB, operator, records, fetchImpl };
}

const workerFetch = createFetch();

function request(path, { method = "GET", body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return new Request(`${ORIGIN}${path}`, init);
}
const human = (session) => ({ cookie: session.cookie });
const operatorHeaders = () => ({ "X-Agent-Token": OPERATOR_TOKEN });
const badOperatorHeaders = () => ({ "X-Agent-Token": "not-the-operator-token" });
const expiredHeaders = () => ({ cookie: "better-auth.session_token=expired-or-forged-value",
  "X-Agent-Token": "not-the-operator-token" });

function bodyText(response) { return response.clone().text(); }
function callsFor(state, sql) { return state.calls.filter((call) => call.sql === sql); }
function sqlIndexOf(state, sql) { return state.calls.findIndex((call) => call.sql === sql); }
function assertNoSentinel(text, label) {
  for (const value of Object.values(SENTINEL)) {
    assert.equal(String(text).includes(value), false, `${label} leaked ${value}`);
  }
}
async function governorFactory() {
  const governor = createGovernor({ storage: createMemoryStorage({}) });
  await governor.initialize();
  await governor.configureTotals({ galaxy: { jobs: 1000, bytes: 10000000 } });
  return governor;
}
function phyloContext(f, { body = {}, headers = {}, envOverrides = {}, responder = null, mutateDb,
  governorOut } = {}) {
  const env = { ...f.env, ...envOverrides };
  if (mutateDb) mutateDb(env.AI_DB);
  const stub = responder ? responder : null;
  if (stub) env.FETCH_IMPL = stub.fetchImpl;
  const factory = async () => {
    if (governorOut) governorOut.factoryCalls = (governorOut.factoryCalls ?? 0) + 1;
    const governor = await governorFactory();
    if (governorOut) governorOut.governor = governor;
    return governor;
  };
  return {
    request: request("/api/ai/workflows/phylo/run", { method: "POST", body,
      headers: { "CF-Connecting-IP": `m7212-${randomBytes(4).toString("hex")}`, ...headers } }),
    env, params: {}, deps: { governorFactory: factory },
    fetchImpl: stub?.fetchImpl
  };
}

/**
 * Review F1: a policy denial must never reach the reservation path. The gate
 * now checks approval/ownership/consent before creating the governor at all,
 * so the factory call count is the direct proof that reserve() never ran.
 */
function assertNoReservation(governorOut, label) {
  assert.equal(governorOut?.factoryCalls ?? 0, 0, `${label}: reservation path was entered`);
  if (governorOut?.governor) {
    const state = governorOut.governor.state;
    assert.deepEqual(state.reservations, {}, `${label}: reservation leaked`);
    assert.equal(state.reserved?.galaxy?.jobs ?? 0, 0, `${label}: reserved jobs leaked`);
  }
}

// ===========================================================================
// 1-6: protein HTTP boundary
// ===========================================================================

test("1 anonymous protein result/status/domains: denied, zero protein_runs reads, zero fetch", async () => {
  for (const route of ["result", "status", "domains"]) {
    const f = await setup();
    const response = await workerFetch(request(`/api/ai/workflows/protein/${route}?run_id=${JOB_A}`), f.env, {});
    assert.equal(response.status, 401, route);
    const text = await bodyText(response);
    assertNoSentinel(text, `anonymous ${route}`);
    assert.equal(callsFor(f.state, SQL.getProteinRunByPublicId).length, 0, route);
    assert.equal(callsFor(f.state, SQL.getProteinRunByJobId).length, 0, route);
    assert.equal(callsFor(f.state, SQL.getProteinRunPublicIdByJobId).length, 0, route);
    assert.equal(f.records.length, 0, route);
  }
});

test("2 verified human owner reads protein result/status/domains with the synthetic sentinel", async () => {
  const f = await setup();
  for (const route of ["result", "status", "domains"]) {
    const query = route === "domains" ? `?run_id=${JOB_A}&accession=IPR000001` : `?run_id=${JOB_A}`;
    const response = await workerFetch(request(`/api/ai/workflows/protein/${route}${query}`, { headers: human(f.sessionA) }), f.env, {});
    assert.equal(response.status, 200, `${route}: ${await bodyText(response)}`);
    const text = await bodyText(response);
    if (route === "status") {
      // Status is metadata-only by design; the sentinel lives in result/domains.
      assert.equal(JSON.parse(text).run_id, JOB_A);
    } else {
      assert.equal(text.includes(SENTINEL.protein), true, route);
    }
    assert.ok(sqlIndexOf(f.state, SQL.getJob) >= 0, `${route} authorization SQL`);
  }
  assert.equal(f.records.length, 0);
});

test("3 cross-researcher protein reads are denied without the sentinel", async () => {
  for (const route of ["result", "status", "domains"]) {
    const f = await setup();
    const response = await workerFetch(request(`/api/ai/workflows/protein/${route}?run_id=${JOB_A}`,
      { headers: human(f.sessionB) }), f.env, {});
    assert.equal(response.status, 403, route);
    const text = await bodyText(response);
    assertNoSentinel(text, `cross-owner ${route}`);
    assert.equal(callsFor(f.state, SQL.getProteinRunByPublicId).length, 0, route);
    assert.equal(f.records.length, 0);
  }
});

test("3b ownerless legacy protein result is denied even to a verified human", async () => {
  const f = await setup();
  const legacyRunId = `job_${hex16("e")}`;
  const legacyPlanId = `plan_${hex16("e")}`;
  const missingDatasetId = `ds_${hex16("e")}`;
  const missingRequestId = `req_${hex16("e")}`;

  // Model the historical rows found in staging: a completed private result and
  // its AI job/plan exist, but neither the direct dataset nor the plan request
  // chain supplies an authoritative owner. A valid session must not claim it.
  f.state.tables.plans.push({
    public_id: legacyPlanId, request_id: missingRequestId, version: 1,
    plan_json: JSON.stringify({ workflow_type: "protein", steps: [] }), created_at: iso()
  });
  f.state.tables.jobs.push({
    public_id: legacyRunId, plan_id: legacyPlanId, step_id: "protein_run",
    status: "succeeded", tool_id: "protein.run", params_json: "{}",
    inputs_json: JSON.stringify({ dataset_id: missingDatasetId }), consent_json: "{}",
    backend: "worker", agent_id: "worker", attempts: 1, timeout_s: 120,
    execution_mode: "real", created_at: iso(), started_at: iso(), finished_at: iso()
  });
  f.state.tables.protein_runs.push({
    public_id: legacyRunId, md5: "E".repeat(32), route: "iprscan6",
    provider_job_id: "iprscan6-legacy-ownerless", state: "succeeded",
    result_json: JSON.stringify({
      run_id: legacyRunId, status: "succeeded", synthetic_marker: SENTINEL.protein
    }),
    created_at: iso(), completed_at: iso()
  });

  const response = await workerFetch(request(
    `/api/ai/workflows/protein/result?run_id=${legacyRunId}`,
    { headers: human(f.sessionA) }
  ), f.env, {});

  assert.equal(response.status, 403, await bodyText(response));
  assertNoSentinel(await bodyText(response), "ownerless legacy protein result");
  assert.equal(callsFor(f.state, SQL.getJob).length, 1, "the gate resolves the existing AI job");
  assert.equal(callsFor(f.state, SQL.getDatasetOwnership).some((call) =>
    call.values[0] === missingDatasetId), true, "the missing direct owner relation is checked");
  assert.equal(callsFor(f.state, SQL.getAiRequest).some((call) =>
    call.values[0] === missingRequestId), true, "the missing request owner relation is checked");
  assert.equal(callsFor(f.state, SQL.getProteinRunByPublicId).length, 0,
    "the private result row is never read when owner resolution fails");
  assert.equal(f.records.length, 0, "denial performs no provider egress");
});

test("4 operator-token-only protein reads are denied on every route", async () => {
  for (const route of ["result", "status", "domains"]) {
    const f = await setup();
    const response = await workerFetch(request(`/api/ai/workflows/protein/${route}?run_id=${JOB_A}`,
      { headers: operatorHeaders() }), f.env, {});
    assert.equal(response.status, 401, route);
    assertNoSentinel(await bodyText(response), `operator ${route}`);
    assert.equal(callsFor(f.state, SQL.getProteinRunByPublicId).length, 0, route);
    assert.equal(f.records.length, 0);
  }
});

test("5 invalid operator token plus expired/invalid session is denied", async () => {
  for (const headers of [badOperatorHeaders(), expiredHeaders()]) {
    const f = await setup();
    const response = await workerFetch(request(`/api/ai/workflows/protein/result?run_id=${JOB_A}`, { headers }), f.env, {});
    assert.equal(response.status, 401);
    assertNoSentinel(await bodyText(response), "invalid/expired");
    assert.equal(f.records.length, 0);
  }
});

test("6 job_id resolves the public id by metadata-only SQL before the result read", async () => {
  const f = await setup();
  const response = await workerFetch(request(`/api/ai/workflows/protein/result?job_id=iprscan6-a111`,
    { headers: human(f.sessionA) }), f.env, {});
  assert.equal(response.status, 200, await bodyText(response));
  const metaIndex = sqlIndexOf(f.state, SQL.getProteinRunPublicIdByJobId);
  const jobIndex = sqlIndexOf(f.state, SQL.getJob);
  const resultIndex = sqlIndexOf(f.state, SQL.getProteinRunByJobId);
  assert.ok(metaIndex >= 0 && jobIndex > metaIndex && resultIndex > jobIndex,
    `metadata lookup (${metaIndex}) < authorization (${jobIndex}) < result read (${resultIndex})`);
  assert.equal((await bodyText(response)).includes(SENTINEL.protein), true);
});

test("7 anonymous and operator-only callers can use public protein annotation without replaying private results", async () => {
  for (const headers of [{}, operatorHeaders()]) {
    const f = await setup(proteinResponder);
    const response = await workerFetch(request("/api/ai/workflows/protein/annotate", {
      method: "POST", headers, body: { mode: "fasta", fasta_text: PROTEIN_FASTA }
    }), f.env, {});
    assert.equal(response.status, 200, await bodyText(response));
    const text = await bodyText(response);
    const body = JSON.parse(text);
    assert.ok(/^job_[0-9a-f]{16}$/.test(body.run_id));
    assertNoSentinel(text, "public protein annotation");
    const publicDataset = f.state.tables.datasets.find((row) => row.public_id === `ds_${body.run_id.slice(4)}`);
    assert.equal(publicDataset?.owner, "public", "anonymous output is isolated in the public scope");

    const detailResponse = await workerFetch(request(`/api/ai/runs/${body.run_id}`), f.env, {});
    const detailText = await bodyText(detailResponse);
    assert.equal(detailResponse.status, 200, detailText.slice(0, 300));
    assert.equal(detailText.includes(body.run_id), true, "public protein run detail is readable");
    assertNoSentinel(detailText, "public protein run detail");

    const recoveryResponse = await workerFetch(request(`/api/ai/runs/${body.run_id}/recovery`), f.env, {});
    const recoveryText = await bodyText(recoveryResponse);
    assert.equal(recoveryResponse.status, 200, recoveryText.slice(0, 300));
    assertNoSentinel(recoveryText, "public protein run recovery");
  }
});

test("8 annotate: verified owner annotation persists an owner-bearing run", async (t) => {
  const f = await setup(proteinResponder);
  const response = await workerFetch(request("/api/ai/workflows/protein/annotate", {
    method: "POST", headers: human(f.sessionA), body: { mode: "fasta", fasta_text: PROTEIN_FASTA }
  }), f.env, {});
  assert.equal(response.status, 200, await bodyText(response));
  const body = JSON.parse(await bodyText(response));
  assert.equal(body.deduped, undefined);
  assert.ok(/^job_[0-9a-f]{16}$/.test(body.run_id));
  const ownedDataset = f.state.tables.datasets.find((row) => row.public_id === `ds_${body.run_id.slice(4)}`);
  assert.equal(ownedDataset?.owner, f.sessionA.owner, "persisted run dataset is server-owned");
  const ownedRequest = f.state.tables.ai_requests.find((row) => row.dataset_id === ownedDataset?.public_id);
  assert.equal(ownedRequest?.dataset_id, ownedDataset?.public_id);
  assert.equal(f.records.length > 0, true, "the offline protein fixture responder was used");
});

test("9 annotate: cross-owner MD5 dedupe cannot replay another researcher's result", async () => {
  const f = await setup(proteinResponder);
  // Seed a stored run whose MD5 matches this exact sequence, owned by B.
  const { parseProteinFasta } = await import("../functions/api/protein/provider.js");
  const parsed = parseProteinFasta(PROTEIN_FASTA);
  const md5Key = parsed.records.map((record) => String(record.md5).toUpperCase()).join(",").slice(0, 2000);
  f.state.tables.protein_runs.push({
    public_id: JOB_B, md5: md5Key, route: "precomputed", provider_job_id: null, state: "succeeded",
    result_json: JSON.stringify({ run_id: JOB_B, status: "succeeded",
      route_label: "precomputed_reference_annotation", synthetic_marker: SENTINEL.protein,
      proteins: [{ id: "stolen", md5: md5Key, annotation: { features: [] } }] }),
    created_at: iso(), completed_at: iso()
  });
  const response = await workerFetch(request("/api/ai/workflows/protein/annotate", {
    method: "POST", headers: human(f.sessionA), body: { mode: "fasta", fasta_text: PROTEIN_FASTA }
  }), f.env, {});
  assert.equal(response.status, 200, await bodyText(response));
  const body = JSON.parse(await bodyText(response));
  assert.notEqual(body.run_id, JOB_B);
  assert.equal(body.deduped, undefined, "cross-owner dedupe was skipped");
  assertNoSentinel(await bodyText(response), "cross-owner annotate");
  assert.equal(callsFor(f.state, SQL.getProteinRunsByMd5AndRoute).length, 1);
});

test("10 protein /plan stays unchanged: input validation only, no stored read or job submit", async () => {
  const f = await setup();
  const response = await workerFetch(request("/api/ai/workflows/protein/plan", {
    method: "POST", headers: human(f.sessionA), body: { mode: "fasta", fasta_text: PROTEIN_FASTA }
  }), f.env, {});
  assert.equal(response.status, 200, await bodyText(response));
  assert.equal(callsFor(f.state, SQL.getProteinRunByPublicId).length, 0);
  assert.equal(callsFor(f.state, SQL.insertProteinRun).length, 0);
});

// ===========================================================================
// 11-22: phylogenetics execution + tool probe
// ===========================================================================

const PHYLO_BODY = { fasta_text: PHYLO_INPUT, filename: "phylo.fasta", objective: "m7212 offline",
  sequence_type: "dna", reviewed_input_sha256: PHYLO_INPUT_SHA256, approved: true, consent_granted: true };

test("11 public phylo run without explicit approval is rejected before adapter discovery or private reads", async () => {
  const f = await setup();
  const sentinelsBefore = f.state.calls.length;
  const response = await onPhyloRun(phyloContext(f, { headers: { "CF-Connecting-IP": "m7212-anon" } }));
  assert.equal(response.status, 400);
  const deniedText = await response.text();
  assert.equal(JSON.parse(deniedText).code, "approval_required");
  assert.equal(f.records.length, 0);
  assert.equal(f.state.calls.slice(sentinelsBefore)
    .filter((call) => call.sql === SQL.getDataset || call.sql === SQL.getDatasetOwnership || call.sql === SQL.insertDataset).length, 0);
  assert.equal(deniedText.includes(SENTINEL.phylo), false);
});

test("12 operator-only caller cannot bypass public phylo approval and consent", async () => {
  const f = await setup();
  const response = await onPhyloRun(phyloContext(f, { headers: { ...operatorHeaders(), "CF-Connecting-IP": "m7212-op" } }));
  assert.equal(response.status, 400);
  const deniedText = await response.text();
  assert.equal(JSON.parse(deniedText).code, "approval_required");
  assert.equal(f.records.length, 0);
  assert.equal(callsFor(f.state, SQL.insertDataset).length, 0);
  assert.equal(deniedText.includes(SENTINEL.phylo), false);
});

test("13 phylo run human + approval + strict consent: allowed through the gated onRequest", async (t) => {
  const f = await setup();
  const stub = galaxyStub(f.records);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = stub.fetchImpl;
  t.after(() => { globalThis.fetch = originalFetch; });
  const governorOut = {};
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-allowed" },
    body: PHYLO_BODY, responder: stub, governorOut
  }));
  const text = await bodyText(response);
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text);
  assert.equal(body.workflow_completed, true);
  assert.equal(body.tree_newick, PHYLO_TREE);
  assert.ok(stub.record.some((call) => call.url.includes("/api/tools")));
  assert.equal(callsFor(f.state, SQL.insertDataset).length, 1);
  // An authorized run reserves, then consumes: no reservation may leak.
  assert.deepEqual(governorOut.governor.state.reservations, {});
  assert.equal(governorOut.governor.state.reserved?.galaxy?.jobs ?? 0, 0);
});

test("14 phylo run stored consent bound to an owned dataset and hash: allowed", async (t) => {
  const f = await setup();
  // The registered dataset + stored consent refer to these exact phylo bytes.
  f.state.tables.datasets.find((row) => row.public_id === DS_A).sha256 = PHYLO_INPUT_SHA256;
  f.state.tables.provider_consents.find((row) => row.public_id === CONSENT_A).dataset_sha256 = PHYLO_INPUT_SHA256;
  const stub = galaxyStub(f.records);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = stub.fetchImpl;
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-consent" },
    body: { ...PHYLO_BODY, consent_granted: undefined, dataset_id: DS_A, consent_id: CONSENT_A },
    responder: stub
  }));
  assert.equal(response.status, 200, await bodyText(response));
  assert.equal(callsFor(f.state, PROVIDER_SQL.getConsentRecord).length, 1);
  assert.equal(callsFor(f.state, SQL.insertDataset).length, 1);
});

test("15 phylo run missing approval: 400 approval_required with zero fetch and zero reservation", async () => {
  const f = await setup();
  const governorOut = {};
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-no-approval" },
    body: { fasta_text: PHYLO_INPUT, consent_granted: true }, governorOut
  }));
  assert.equal(response.status, 400);
  assert.equal(JSON.parse(await bodyText(response)).code, "approval_required");
  assert.equal(f.records.length, 0);
  assert.equal(callsFor(f.state, SQL.insertDataset).length, 0);
  assertNoReservation(governorOut, "missing approval");
});

test("16 phylo run truthy-string approval is rejected with zero reservation", async () => {
  const f = await setup();
  const governorOut = {};
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-truthy-approval" },
    body: { ...PHYLO_BODY, approved: "true" }, governorOut
  }));
  assert.equal(response.status, 400);
  assert.equal(JSON.parse(await bodyText(response)).code, "approval_required");
  assert.equal(f.records.length, 0);
  assertNoReservation(governorOut, "truthy approval");
});

test("17 phylo run missing consent: 400 consent_required with zero fetch and zero reservation", async () => {
  const f = await setup();
  const governorOut = {};
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-no-consent" },
    body: { fasta_text: PHYLO_INPUT, reviewed_input_sha256: PHYLO_INPUT_SHA256, approved: true }, governorOut
  }));
  assert.equal(response.status, 400);
  assert.equal(JSON.parse(await bodyText(response)).code, "consent_required");
  assert.equal(f.records.length, 0);
  assert.equal(callsFor(f.state, SQL.insertDataset).length, 0);
  assertNoReservation(governorOut, "missing consent");
});

test("18 phylo run truthy-string consent is rejected with zero reservation", async () => {
  const f = await setup();
  const governorOut = {};
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-truthy-consent" },
    body: { ...PHYLO_BODY, consent_granted: "yes" }, governorOut
  }));
  assert.equal(response.status, 400);
  assert.equal(JSON.parse(await bodyText(response)).code, "consent_required");
  assert.equal(f.records.length, 0);
  assertNoReservation(governorOut, "truthy consent");
});

test("19 phylo run provider disabled: 403 before adapter creation, zero fetch", async () => {
  const f = await setup();
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-disabled" },
    body: PHYLO_BODY, envOverrides: { GALAXY_ENABLED: "false" }
  }));
  assert.equal(response.status, 403);
  assert.equal(JSON.parse(await bodyText(response)).code, "provider_disabled");
  assert.equal(f.records.length, 0, "adapter/capability discovery never ran");
  assert.equal(callsFor(f.state, SQL.insertDataset).length, 0);
});

test("20 phylo run DB unavailable: 503 fail-closed with zero fetch", async () => {
  const f = await setup();
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-nodb" },
    body: PHYLO_BODY, envOverrides: { AI_DB: null }
  }));
  assert.equal(response.status, 503);
  assert.equal(f.records.length, 0);
});

test("21 phylo run cross-owner dataset_id: denied with zero fetch and zero reservation", async () => {
  const f = await setup();
  const governorOut = {};
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-cross-ds" },
    body: { ...PHYLO_BODY, dataset_id: DS_B, consent_granted: undefined, consent_id: CONSENT_A },
    governorOut
  }));
  assert.equal(response.status, 403);
  assertNoSentinel(await bodyText(response), "cross-owner dataset");
  assert.equal(f.records.length, 0);
  assert.equal(callsFor(f.state, SQL.insertDataset).length, 0);
  assertNoReservation(governorOut, "cross-owner dataset");
});


test("23 phylo execution rejects a stale fingerprint before consent or budget reservation", async () => {
  const f = await setup();
  const governorOut = {};
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-stale-input-hash" },
    body: { ...PHYLO_BODY, reviewed_input_sha256: "d".repeat(64) },
    governorOut
  }));
  assert.equal(response.status, 409);
  assert.equal(JSON.parse(await bodyText(response)).code, "approval_input_mismatch");
  assert.equal(f.records.length, 0);
  assertNoReservation(governorOut, "stale reviewed phylo FASTA");
});

test("24 phylo execution rejects FASTA bytes that differ from the owned registered dataset", async () => {
  const f = await setup();
  const changedFasta = PHYLO_INPUT.replace("taxon_b", "taxon_b_changed");
  const changedHash = new Sha256Stream().update(new TextEncoder().encode(changedFasta)).digestHex();
  const response = await onPhyloRun(phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-dataset-content-mismatch" },
    body: {
      ...PHYLO_BODY,
      fasta_text: changedFasta,
      reviewed_input_sha256: changedHash,
      dataset_id: DS_A,
      consent_id: CONSENT_A,
      consent_granted: undefined
    }
  }));
  assert.equal(response.status, 403);
  assert.equal(JSON.parse(await bodyText(response)).code, "dataset_content_mismatch");
  assert.equal(f.records.length, 0, "dataset/content mismatch is denied before any Galaxy request");
  assert.equal(callsFor(f.state, SQL.insertDataset).length, 0);
});

test("25 matching owned dataset and reviewed FASTA reach governor but stop before Galaxy", async () => {
  const f = await setup();
  f.state.tables.datasets.find((row) => row.public_id === DS_A).sha256 = PHYLO_INPUT_SHA256;
  f.state.tables.provider_consents.find((row) => row.public_id === CONSENT_A).dataset_sha256 = PHYLO_INPUT_SHA256;
  const context = phyloContext(f, {
    headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-dataset-content-match" },
    body: {
      ...PHYLO_BODY,
      dataset_id: DS_A,
      consent_id: CONSENT_A,
      consent_granted: undefined
    }
  });
  context.deps.governorFactory = async () => { throw new Error("OFFLINE_STOP_BEFORE_GALAXY"); };
  const response = await onPhyloRun(context);
  assert.equal(response.status, 503);
  assert.equal(JSON.parse(await bodyText(response)).code, "governor_unavailable");
  assert.equal(f.records.length, 0);
  assert.equal(callsFor(f.state, SQL.insertDataset).length, 0);
});

test("22 phylo tool probe: anonymous/operator/disabled denied with zero fetch; human enabled allowed", async (t) => {
  for (const headers of [{ "CF-Connecting-IP": "m7212-tool-anon" },
    { ...operatorHeaders(), "CF-Connecting-IP": "m7212-tool-op" }]) {
    const f = await setup();
    const response = await onPhyloTool({ request: request(`/api/ai/workflows/phylo/tool?tool_id=upload1&version=1`,
      { headers }), env: f.env, params: {} });
    assert.equal(response.status, 401);
    assert.equal(f.records.length, 0);
  }
  const f = await setup();
  const disabled = await onPhyloTool({ request: request(`/api/ai/workflows/phylo/tool?tool_id=upload1&version=1`,
    { headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-tool-off" } }),
    env: { ...f.env, GALAXY_ENABLED: "false" }, params: {} });
  assert.equal(disabled.status, 403);
  assert.equal(JSON.parse(disabled.headers.get("X-Error-Detail") ?? "{}").code, "provider_disabled");
  assert.equal(f.records.length, 0);

  const { fetchImpl, records } = outboundRecorder(async () => json({ ok: true }));
  // tool.js uses the ambient fetch (as in production); the recorder replaces it
  // for this one labelled OFFLINE probe and is restored immediately afterwards.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => { globalThis.fetch = originalFetch; });
  const allowed = await onPhyloTool({ request: request(`/api/ai/workflows/phylo/tool?tool_id=upload1&version=1`,
    { headers: { ...human(f.sessionA), "CF-Connecting-IP": "m7212-tool-ok" } }),
    env: { ...f.env, FETCH_IMPL: fetchImpl }, params: {} });
  assert.equal(allowed.status, 200);
  assert.equal(records.length > 0, true, "verified human may probe the enabled provider");
});

// ===========================================================================
// 23-31: provider job routes
// ===========================================================================

const JOB_PATHS = [
  ["status", (id, headers) => request(`/api/providers/jobs/${id}`, { headers }), "GET"],
  ["artifacts", (id, headers) => request(`/api/providers/jobs/${id}/artifacts`, { headers }), "GET"],
  ["cancel", (id, headers) => request(`/api/providers/jobs/${id}/cancel`, { method: "POST", headers, body: {} }), "POST"]
];

async function dispatchJob(f, name, id, headers, envOverrides = {}) {
  const entry = JOB_PATHS.find(([routeName]) => routeName === name);
  const env = { ...f.env, ...envOverrides };
  if (!envOverrides.FETCH_IMPL) {
    const { fetchImpl, record } = providerStub([]);
    env.FETCH_IMPL = fetchImpl;
    env.__records = record;
  }
  return { response: await workerFetch(entry[1](id, headers), env, {}), env };
}

test("23 provider job status/artifacts/cancel: anonymous -> 401", async () => {
  for (const [name] of JOB_PATHS) {
    const f = await setup();
    const { response, env } = await dispatchJob(f, name, PROVIDER_JOB_A, {});
    assert.equal(response.status, 401, name);
    assert.equal(env.__records.length, 0);
    assertNoSentinel(await bodyText(response), `anonymous ${name}`);
  }
});

test("24 provider job routes: invalid token / expired session -> 401", async () => {
  for (const headers of [badOperatorHeaders(), expiredHeaders()]) {
    for (const [name] of JOB_PATHS) {
      const f = await setup();
      const { response, env } = await dispatchJob(f, name, PROVIDER_JOB_A, headers);
      assert.equal(response.status, 401, name);
      assert.equal(env.__records.length, 0);
    }
  }
});

test("25 provider job routes: verified human owner -> 200 on all three", async () => {
  for (const [name] of JOB_PATHS) {
    const f = await setup();
    const { response } = await dispatchJob(f, name, PROVIDER_JOB_A, human(f.sessionA));
    assert.equal(response.status, 200, `${name}: ${await bodyText(response)}`);
  }
});

test("26 provider job routes: operator token on a usr_ job -> neutral 404", async () => {
  for (const [name] of JOB_PATHS) {
    const f = await setup();
    const { response, env } = await dispatchJob(f, name, PROVIDER_JOB_A, operatorHeaders());
    assert.equal(response.status, 404, name);
    const text = await bodyText(response);
    assert.equal(text.includes(PROVIDER_JOB_A), false, name);
    assert.equal(text.includes("galaxy"), false, name);
    assert.equal(env.__records.length, 0);
  }
});

test("27 provider job routes: human session on an owner_ job -> neutral 404", async () => {
  for (const [name] of JOB_PATHS) {
    const f = await setup();
    const { response, env } = await dispatchJob(f, name, PROVIDER_JOB_OP, human(f.sessionA));
    assert.equal(response.status, 404, name);
    assert.equal((await bodyText(response)).includes(PROVIDER_JOB_OP), false);
    assert.equal(env.__records.length, 0);
  }
});

test("28 provider job routes: correctly scoped operator owner -> 200", async () => {
  for (const [name] of JOB_PATHS) {
    const f = await setup();
    const { response } = await dispatchJob(f, name, PROVIDER_JOB_OP, operatorHeaders());
    assert.equal(response.status, 200, `${name}: ${await bodyText(response)}`);
  }
});

test("29 provider job routes: different owner and disabled provider are denied before any provider call", async () => {
  const f = await setup();
  const cross = await dispatchJob(f, "status", PROVIDER_JOB_B, human(f.sessionA));
  assert.equal(cross.response.status, 404);
  assert.equal(cross.env.__records.length, 0);

  const disabled = await dispatchJob(f, "status", PROVIDER_JOB_OFF, human(f.sessionA));
  assert.equal(disabled.response.status, 403);
  assert.equal(disabled.response.headers.get("X-Provider"), "smartsbio");
  assert.equal(disabled.env.__records.length, 0, "flag check precedes provider egress");
});

test("30 provider job DB-unavailable fail-closed on every route", async () => {
  for (const [name] of JOB_PATHS) {
    const f = await setup();
    const { response, env } = await dispatchJob(f, name, PROVIDER_JOB_A, human(f.sessionA), { AI_DB: null });
    assert.equal(response.status, 503, name);
    assert.equal(env.__records.length, 0);
  }
});

test("31 provider job submit still requires human, consent and governor (consent IS the approval gate)", async () => {
  const f = await setup();
  const path = "/api/providers/jobs";
  const body = { provider: "galaxy", tool_id: "synthetic", dataset_id: DS_A, consent_id: CONSENT_A,
    size_bytes: 1, input_hash: "f".repeat(64) };
  const anonymous = await workerFetch(request(path, { method: "POST", body }), f.env, {});
  assert.equal(anonymous.status, 401);
  assert.equal(f.records.length, 0);

  const noConsent = await workerFetch(request(path, { method: "POST", headers: human(f.sessionA),
    body: { ...body, consent_id: undefined } }), f.env, {});
  assert.equal(noConsent.status, 400);
  // Capability discovery is metadata-only; no job submission POST may follow
  // a missing consent (consent is the approval gate for external egress).
  assert.equal(f.records.some((call) => String(call[1]?.method ?? "").toUpperCase() === "POST"), false,
    "no job submission without the consent approval gate");
});

// ===========================================================================
// 32-36: Galaxy artifact routes
// ===========================================================================

function artifactStub(record) {
  const content = GALAXY_FIXTURE.content;
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    record.push({ url, method: String(init.method ?? "GET"), label: "OFFLINE_ARTIFACT_STUB" });
    if (url.includes("/get_content_as_text")) return json({ item_data: content, truncated: false });
    if (url.includes("/api/jobs/")) return json({ id: url.slice(url.lastIndexOf("/") + 1),
      state: "ok", history_id: GALAXY_FIXTURE.history_id });
    if (url.includes("/api/datasets/")) return json(GALAXY_FIXTURE.input_dataset);
    return json({});
  };
  return { fetchImpl, record };
}

async function dispatchArtifact(f, path, headers, envOverrides = {}) {
  const env = { ...f.env, ...envOverrides };
  if (!envOverrides.FETCH_IMPL) {
    const { fetchImpl, record } = artifactStub([]);
    env.FETCH_IMPL = fetchImpl;
    env.__records = record;
  }
  return { response: await workerFetch(request(path, { headers }), env, {}), env };
}

test("32 galaxy artifacts list/metadata/download: anonymous and invalid token -> 401", async () => {
  for (const path of ["/api/providers/galaxy/artifacts",
    `/api/providers/galaxy/datasets/${ART_OP}/metadata`,
    `/api/providers/galaxy/datasets/${ART_OP}/download`]) {
    for (const headers of [{}, badOperatorHeaders()]) {
      const f = await setup();
      const { response, env } = await dispatchArtifact(f, path, headers);
      assert.equal(response.status, 401, path);
      assert.equal(env.__records.length, 0);
    }
  }
});

test("33 galaxy artifacts: valid operator + owned dataset -> 200 on list/metadata/download", async () => {
  const f = await setup();
  const list = await dispatchArtifact(f, "/api/providers/galaxy/artifacts?limit=50", operatorHeaders());
  assert.equal(list.response.status, 200, await bodyText(list.response));
  const listBody = JSON.parse(await bodyText(list.response));
  assert.deepEqual(listBody.artifacts.map((item) => item.id), [ART_OP]);
  assert.equal(list.env.__records.length, 0, "list is metadata-only");

  const meta = await dispatchArtifact(f, `/api/providers/galaxy/datasets/${ART_OP}/metadata`, operatorHeaders());
  assert.equal(meta.response.status, 200, await bodyText(meta.response));
  assert.equal(JSON.parse(await bodyText(meta.response)).artifact.id, ART_OP);

  const download = await dispatchArtifact(f, `/api/providers/galaxy/datasets/${ART_OP}/download`, operatorHeaders());
  assert.equal(download.response.status, 200, await bodyText(download.response));
  assert.equal(await bodyText(download.response), GALAXY_FIXTURE.content);
});

test("34 galaxy artifacts: dataset owned by another operator or by a human -> neutral 404", async () => {
  for (const artifactId of [ART_A, ART_B]) {
    const f = await setup();
    const other = await dispatchArtifact(f, `/api/providers/galaxy/datasets/${artifactId}/download`, operatorHeaders());
    assert.equal(other.response.status, 404, artifactId);
    const text = await bodyText(other.response);
    assert.equal(text.includes(artifactId), false);
    assert.equal(text.includes("galaxy"), false);
    assert.equal(other.env.__records.length, 0, "no download after owner mismatch");
  }
});

test("35 arbitrary artifact id with mismatched owner -> 404 with zero provider fetch/download", async () => {
  const f = await setup();
  f.state.tables.galaxy_artifacts.push({ ...f.state.tables.galaxy_artifacts[0],
    public_id: "art_ffffffffffffffff", dataset_id: DS_A });
  const { response, env } = await dispatchArtifact(f,
    "/api/providers/galaxy/datasets/art_ffffffffffffffff/download", operatorHeaders());
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("X-Artifact-Id"), null);
  assert.equal(env.__records.length, 0);
  assert.equal(f.state.tables.galaxy_artifact_downloads?.length ?? 0, 0);
});

test("36 galaxy artifact list is bounded <=100 and filters cross-owned rows", async () => {
  const f = await setup();
  for (let index = 0; index < 150; index += 1) {
    f.state.tables.galaxy_artifacts.push({ ...f.state.tables.galaxy_artifacts[2],
      public_id: `art_${String(index).padStart(16, "0")}` });
  }
  const { response } = await dispatchArtifact(f, "/api/providers/galaxy/artifacts?limit=500", operatorHeaders());
  assert.equal(response.status, 200, await bodyText(response));
  const body = JSON.parse(await bodyText(response));
  assert.ok(body.count <= 100);
  assert.equal(body.count > 1, true);
  assert.equal(body.artifacts.every((item) => item.id.startsWith("art_0") || item.id === ART_OP), true);
  assert.equal(body.artifacts.some((item) => item.id === ART_A || item.id === ART_B), false);
});

test("40 galaxy list applies the owner predicate in SQL before LIMIT (own rows are not truncated away)", async () => {
  const f = await setup();
  // 150 cross-owned rows with NEWER timestamps would fill every page under the
  // old list-then-filter implementation.
  for (let index = 0; index < 150; index += 1) {
    f.state.tables.galaxy_artifacts.push({
      ...f.state.tables.galaxy_artifacts[0],
      public_id: `art_f${String(index).padStart(15, "0")}`,
      dataset_id: DS_A,
      created_at: new Date(Date.parse(iso()) + index * 1000).toISOString()
    });
  }
  // The caller's own artifact is the OLDEST row: only an owner predicate
  // applied by D1 BEFORE ORDER/LIMIT can keep it in a limit=10 page.
  f.state.tables.galaxy_artifacts.find((row) => row.public_id === ART_OP).created_at =
    new Date(Date.parse(iso()) - 1_000_000).toISOString();

  const { response } = await dispatchArtifact(f, "/api/providers/galaxy/artifacts?limit=10", operatorHeaders());
  assert.equal(response.status, 200, await bodyText(response));
  const body = JSON.parse(await bodyText(response));
  assert.equal(body.artifacts.some((item) => item.id === ART_OP), true, "caller-owned row survived truncation");
  assert.equal(body.artifacts.some((item) => item.id.startsWith("art_f")), false, "cross-owned row never listed");
  assert.equal(body.count, 1);

  const listCall = f.state.calls.find((call) => call.sql === GALAXY_ARTIFACT_SQL.listArtifactsForOwner);
  assert.ok(listCall, "the owner-scoped metadata query was used");
  assert.match(listCall.sql, /d\.owner = \?/);
  assert.match(listCall.sql, /p\.owner = \?/);
  assert.equal(listCall.values[0], f.operator);
});

test("37 galaxy artifact DB-unavailable fail-closed before any provider call", async () => {
  const f = await setup();
  f.db.__fault = true;
  const { response, env } = await dispatchArtifact(f,
    `/api/providers/galaxy/datasets/${ART_OP}/download`, operatorHeaders());
  // A D1 fault while resolving the artifact is fail-closed (no body, no URL,
  // no provider call). The Worker surfaces it as a generic 500.
  assert.equal(response.status >= 500, true);
  assert.equal(env.__records.length, 0);
});

// ===========================================================================
// 38-39: unchanged public boundaries / M7.21 assistant regression
// ===========================================================================

test("38 public demo read-only boundary is unchanged", async () => {
  const f = await setup();
  const anonymous = await authorizeRunAccess(request(`/api/ai/runs/${DEMO_RUN}`), f.env, DEMO_RUN);
  assert.equal(anonymous.allowed, true);
  assert.equal(anonymous.demo, true);

  const denied = await guardRunRequest({
    request: request(`/api/ai/runs/${DEMO_RUN}/advance`, {
      method: "POST", body: { run_id: DEMO_RUN, approved: true }
    }), env: f.env, params: { id: DEMO_RUN }
  }, { fromBody: true, requireApproval: true });
  assert.equal(denied.response.status, 403);
  assert.equal(JSON.parse(await bodyText(denied.response)).code, "demo_read_only");
  assert.equal(demoReadOnly(request("/x"), DEMO_RUN).status, 403);
});

test("39 public assistant reports unavailable inference without exposing private results", async () => {
  const f = await setup();
  const response = await onChat({
    request: request("/api/assistant/chat", { method: "POST",
      body: { message: "summarise my private result" } }),
    env: f.env, params: {}, deps: {}
  });
  assert.equal(response.status, 503);
  assertNoSentinel(await bodyText(response), "unavailable public assistant");
  assert.equal(f.records.length, 0);
});
