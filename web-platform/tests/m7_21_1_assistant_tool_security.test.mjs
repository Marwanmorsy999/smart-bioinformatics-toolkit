// M7.21.1 — assistant chat human gate + independent stored-result tool
// authorization. All identities are REAL Better Auth sessions (in-memory
// SQLite), all stored rows are synthetic and clearly labelled fixtures, and
// every network attempt is recorded by a fetch double that always throws.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import { createAuth } from "../functions/api/auth/config.js";
import { getSession, AUTH_UNCONFIGURED } from "../functions/api/auth/_lib.js";
import { humanSession, humanHeaders } from "./helpers/human-session.js";
import { createFakeD1AI } from "./helpers/fake-d1.mjs";
import {
  SQL, getDb, getRow
} from "../functions/api/ai/_lib.js";
import { onChat, onStatus, UNAVAILABLE_NOTICE } from "../functions/api/assistant/index.js";
import { executeTool } from "../functions/api/assistant/tools.js";
import { executeProteinTool } from "../functions/api/assistant/protein-tools.js";
import {
  createToolContext, authorizeStoredResultAccess
} from "../functions/api/assistant/_tool-security.js";
import { onInterpret } from "../functions/api/assistant/research.js";
import { onOrchestrationStatus } from "../functions/api/assistant/orchestration.js";
import { handleAnnotate } from "../functions/api/protein/workflow.js";
import { parseProteinFasta } from "../functions/api/protein/provider.js";
import { onRequest as onProviders } from "../functions/api/providers/index.js";
import { onRequest as onProviderDetail } from "../functions/api/providers/[id]/index.js";
import { onRequest as onProviderCapabilities } from "../functions/api/providers/[id]/capabilities.js";
import { onRequest as onProviderLimits } from "../functions/api/providers/[id]/limits.js";
import { onRequest as onProviderUsage } from "../functions/api/providers/usage.js";

const PROTEIN_FASTA = readFileSync(new URL("./fixtures/m7_13_protein/P04637.fasta", import.meta.url), "utf8");
const PROTEIN_MATCHES = JSON.parse(readFileSync(new URL("./fixtures/m7_13_protein/matches-P04637.json", import.meta.url), "utf8"));
const PROTEIN_UNIPROT = JSON.parse(readFileSync(new URL("./fixtures/m7_13_protein/uniprot-P04637.json", import.meta.url), "utf8"));
const PROTEIN_INTERPRO = JSON.parse(readFileSync(new URL("./fixtures/m7_13_protein/interpro-protein-P04637.json", import.meta.url), "utf8"));
function proteinFetch(url) {
  const text = String(url);
  if (text.includes("rest.uniprot.org")) return new Response(JSON.stringify(PROTEIN_UNIPROT));
  if (text.includes("interpro/api/protein")) return new Response(JSON.stringify(PROTEIN_INTERPRO));
  if (text.includes("/matches/api/matches/")) return new Response(JSON.stringify(PROTEIN_MATCHES));
  if (text.includes("/entry/interpro/IPR")) return new Response(JSON.stringify({ metadata: { go_terms: [] } }));
  return new Response("{}", { status: 404 });
}

const ORIGIN = "https://m7211-security.test";
const OPERATOR_TOKEN = "m7211-operator-token-never-a-human";
const AGENT_HEADER = { "X-Agent-Token": OPERATOR_TOKEN };

// Synthetic, unmistakably-labelled fixture values. None is a scientific result.
const SENTINEL = Object.freeze({
  micro: "M7211_SYNTHETIC_PRIVATE_MICROBIOME_SENTINEL_4c1d",
  protein: "M7211_SYNTHETIC_PRIVATE_PROTEIN_SENTINEL_8b2e",
  sample: "M7211_SYNTHETIC_PRIVATE_SAMPLE_ID_3a7f",
  accession: "IPR_M7211_SYNTHETIC_PRIVATE",
  demo: "M7211_PUBLIC_DEMO_SENTINEL_0001"
});
const RUN_MICRO_A = "job_a111111111111111";
const RUN_MICRO_B = "job_c333333333333333";
const RUN_PROTEIN_A = "job_b222222222222222";
const RUN_PROTEIN_B = "job_d444444444444444";
const DEMO_RUN = "job_a8817e35d7534d98";
const UNKNOWN_RUN = "job_ffffffffffffffff";
const PROJ_A = "proj_1111111111111111";
const PROJ_B = "proj_2222222222222222";
const DS_A = "ds_1111111111111111";
const DS_B = "ds_2222222222222222";
const REQ_MICRO_A = "req_1111111111111111";
const REQ_PROTEIN_A = "req_2222222222222222";
const REQ_MICRO_B = "req_3333333333333333";
const REQ_PROTEIN_B = "req_4444444444444444";
const PLAN_MICRO_A = "plan_1111111111111111";
const PLAN_PROTEIN_A = "plan_2222222222222222";
const PLAN_MICRO_B = "plan_3333333333333333";
const PLAN_PROTEIN_B = "plan_4444444444444444";

function iso() { return "2026-11-29T00:00:00.000Z"; }

function outboundRecorder() {
  const records = [];
  const fetchImpl = async (...args) => {
    records.push(args);
    throw new Error("OUTBOUND_FETCH_FORBIDDEN");
  };
  return { records, fetchImpl };
}

function seedRows(ownerA, ownerB, demoIsDemo = 1) {
  const project = (id, owner, name) => ({
    public_id: id, name, owner, description: "synthetic fixture", scientific_objective: null,
    status: "active", settings_json: "{}", created_at: iso(), updated_at: iso()
  });
  const dataset = (id, projectId, owner) => ({
    public_id: id, project_id: projectId, owner, filename: "synthetic.fasta", sha256: "f".repeat(64),
    size_bytes: 10, mime: "text/plain", storage_ref: "r2://synthetic/private", fasta_text: ">synthetic\nACGT",
    file_format: "fasta", source: "synthetic-fixture", validation_state: "validated",
    provider_history_ref: null, uploaded_at: iso(), created_at: iso(), is_demo: 0
  });
  const request = (id, projectId, datasetId) => ({
    public_id: id, project_id: projectId, dataset_id: datasetId, raw_text: "synthetic fixture",
    inferred_intent: "annotation", confidence: "1", created_at: iso()
  });
  const plan = (id, reqId) => ({
    public_id: id, request_id: reqId, version: 1,
    plan_json: JSON.stringify({ workflow_type: "synthetic", steps: [] }), created_at: iso()
  });
  const job = (id, planId, datasetId) => ({
    public_id: id, plan_id: planId, step_id: "synthetic_step", status: "succeeded",
    tool_id: "protein.run", params_json: "{}", inputs_json: JSON.stringify({ dataset_id: datasetId }),
    consent_json: "{}", backend: "worker", agent_id: "worker", attempts: 1, timeout_s: 120,
    execution_mode: "real", created_at: iso(), started_at: iso(), finished_at: iso()
  });
  const proteinRun = (id, sentinel) => ({
    public_id: id, md5: "A".repeat(32), route: "precomputed", provider_job_id: null, state: "succeeded",
    result_json: JSON.stringify({
      run_id: id, route_label: "precomputed_reference_annotation", status: "succeeded",
      synthetic_marker: sentinel,
      proteins: [{ id: "synthetic_protein", md5: "A".repeat(32), length: 4, annotation: {
        features: [{ source: "synthetic", signature: { accession: SENTINEL.accession, description: sentinel },
          entry: { accession: SENTINEL.accession }, feature_type: "domain", locations: [{ start: 1, end: 4 }] }]
      } }]
    }), created_at: iso(), completed_at: iso()
  });
  const microRun = (id, marker) => ({
    public_id: id, input_sha256: "1".repeat(64), metadata_sha256: "2".repeat(64), state: "succeeded",
    plan_id: id === DEMO_RUN ? null : PLAN_MICRO_A, run_id: null, state_json: "{}",
    result_json: JSON.stringify({ workflow_type: "microbiome", asv: { sample_count: 7 },
      synthetic_marker: marker, sample_id: SENTINEL.sample }), created_at: iso(), completed_at: iso()
  });
  return {
    projects: [project(PROJ_A, ownerA, "Owner A synthetic"), project(PROJ_B, ownerB, "Owner B synthetic")],
    datasets: [dataset(DS_A, PROJ_A, ownerA), dataset(DS_B, PROJ_B, ownerB)],
    ai_requests: [request(REQ_MICRO_A, PROJ_A, DS_A), request(REQ_PROTEIN_A, PROJ_A, DS_A),
      request(REQ_MICRO_B, PROJ_B, DS_B), request(REQ_PROTEIN_B, PROJ_B, DS_B)],
    plans: [plan(PLAN_MICRO_A, REQ_MICRO_A), plan(PLAN_PROTEIN_A, REQ_PROTEIN_A),
      plan(PLAN_MICRO_B, REQ_MICRO_B), plan(PLAN_PROTEIN_B, REQ_PROTEIN_B)],
    jobs: [job(RUN_PROTEIN_A, PLAN_PROTEIN_A, DS_A), job(RUN_PROTEIN_B, PLAN_PROTEIN_B, DS_B)],
    protein_runs: [proteinRun(RUN_PROTEIN_A, SENTINEL.protein), proteinRun(RUN_PROTEIN_B, SENTINEL.protein)],
    microbiome_runs: [microRun(RUN_MICRO_A, SENTINEL.micro), microRun(RUN_MICRO_B, SENTINEL.micro),
      microRun(DEMO_RUN, SENTINEL.demo)],
    microbiome_run_ownership: [
      { run_id: RUN_MICRO_A, owner: ownerA, project_id: PROJ_A, is_demo: 0 },
      { run_id: RUN_MICRO_B, owner: ownerB, project_id: PROJ_B, is_demo: 0 },
      { run_id: DEMO_RUN, owner: null, project_id: null, is_demo: demoIsDemo }
    ]
  };
}

async function signUpHuman(env, label) {
  const auth = createAuth(env, { baseURL: ORIGIN });
  const email = `${label}-${randomBytes(6).toString("hex")}@example.invalid`;
  const response = await auth.handler(new Request(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ name: label, email, password: `Pw!${randomBytes(16).toString("hex")}` })
  }));
  assert.equal(response.status, 200, await response.text());
  const cookie = String(response.headers.get("set-cookie") ?? "").split(";")[0];
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
  assert.ok(session?.user?.id);
  return { cookie, owner: `usr_${session.user.id}`, userId: String(session.user.id), email };
}

async function setup() {
  const { records, fetchImpl } = outboundRecorder();
  const envA = {
    BLAST_DB: {}, AI_AGENT_TOKEN: OPERATOR_TOKEN, FETCH_IMPL: fetchImpl,
    NINEROUTER_ENABLED: "true", NINEROUTER_BASE_URL: "https://router.invalid/v1",
    NINEROUTER_API_KEY: "mock-key-only-for-tests", NINEROUTER_TIMEOUT: "1",
    NINEROUTER_MODEL: "auto",
    // Strict zero-cost gate synthesis for offline labelled doubles only.
    NINEROUTER_ZERO_COST_VERIFIED: "true", NINEROUTER_ZERO_COST_POLICY: "zero-cost-only",
    GALAXY_ENABLED: "true", SMARTSBIO_ENABLED: "false"
  };
  const sessionA = await humanSession(envA, { origin: ORIGIN, label: "m7211-owner-a" });
  const sessionB = await signUpHuman(envA, "m7211-owner-b");
  assert.notEqual(sessionA.owner, sessionB.owner);

  const { db, state } = createFakeD1AI(seedRows(sessionA.owner, sessionB.owner));
  envA.AI_DB = db;
  // Both researchers share the same application D1 and the same Better Auth DB.
  const envB = {
    ...envA, AI_DB: db, BLAST_DB: envA.BLAST_DB,
    AUTH_ENABLED: "true", BETTER_AUTH_SECRET: envA.BETTER_AUTH_SECRET
  };
  return { envA, envB, db, state, sessionA, sessionB, records, fetchImpl };
}

function context(env, { method = "POST", path = "/api/assistant/chat", body, headers = {}, deps = {} } = {}) {
  const init = { method, headers: { "Content-Type": "application/json", ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return { request: new Request(`${ORIGIN}${path}`, init), env, params: {}, deps };
}

function chatDouble({ toolCalls = [], text = "Labelled offline double reply.", envFlag = null } = {}) {
  const calls = [];
  const adapter = {
    test_double: true,
    label: "TEST DOUBLE — offline chat model; not a real AI model",
    config: () => ({ provider: "ninerouter",
      enabled: envFlag ? envFlag.NINEROUTER_ENABLED === "true" : true,
      configured: true, selected_model: "offline-double", model_count: 1, test_double: true }),
    async models() { calls.push({ kind: "models" }); return [{ id: "offline-double" }]; },
    async chat(request) {
      calls.push({ kind: "chat", request });
      const round = calls.length === 1 && toolCalls.length
        ? { text: "", tool_calls: toolCalls, finish_reason: "tool_calls" }
        : { text, finish_reason: "stop" };
      return { ...round, model: "offline-double", usage: null };
    }
  };
  adapter.calls = calls;
  return adapter;
}

const TOOL_CALL = (tool, args) => [{ id: "call_1", type: "function",
  function: { name: tool, arguments: JSON.stringify(args) } }];

function toolContextFor(env, session, path = "/api/assistant/chat") {
  return createToolContext(new Request(`${ORIGIN}${path}`, { headers: humanHeaders(session) }), env,
    { kind: "human", owner: session.owner, userId: session.userId }, { requestId: "req_m7211_test" });
}

function assertNoSentinels(text, label) {
  for (const value of Object.values(SENTINEL)) {
    assert.equal(String(text).includes(value), false, `${label} leaked ${value}`);
  }
}

// ---------------------------------------------------------------------------
// 1-5: chat-level gates
// ---------------------------------------------------------------------------

test("1 anonymous visitor can use text chat but receives no private result tools", async () => {
  const f = await setup();
  const double = chatDouble({ text: "General bioinformatics guidance only." });
  const response = await onChat(context(f.envA, {
    body: { message: "read my private result" }, deps: { adapterFactory: () => double }
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply, "General bioinformatics guidance only.");
  assert.equal(body.generated, true);
  assert.equal(double.calls.length, 1);
  assert.deepEqual(double.calls[0].request.tools.map((tool) => tool.function.name), [
  "sequence-stats.validate", "sequence-stats.profile",
  "microbiome-16s.blast-parse", "microbiome-16s.taxonomy", "phylogenetics.validate",
  "protein.validate",
  "workflow.16s-handoff", "workflow.phylo-handoff", "workflow.microbiome-handoff", "workflow.protein-handoff", "site.open_tool",
  "literature.search", "literature.get", "protein.uniprot", "protein.interpro", "structure.alphafold",
  "structure.pdb", "pathway.reactome", "gene.ensembl", "variant.ensembl", "target.open_targets", "drug.open_targets", "ncbi.entrez",
  "alignment.mafft", "alignment.mafft_status", "alignment.mafft_result", "web.search", "web.read"
]);
  assertNoSentinels(JSON.stringify(body), "anonymous chat body");
  assert.equal(f.records.length, 0);
});

test("2 authenticated owner chat: labelled double runs and returns a generated reply", async () => {
  const f = await setup();
  const double = chatDouble({ text: "Labelled offline double reply." });
  const response = await onChat(context(f.envA, {
    body: { message: "general guidance only" }, headers: humanHeaders(f.sessionA),
    deps: { adapterFactory: () => double }
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply, "Labelled offline double reply.");
  assert.equal(body.generated, true);
  assert.equal(double.calls.length, 1);
  assert.equal(f.records.length, 0);
});

test("3 cross-owner chat cannot read owner A's private result through a model tool call", async () => {
  const f = await setup();
  const double = chatDouble({ toolCalls: TOOL_CALL("microbiome.get_result", { run_id: RUN_MICRO_A }) });
  const response = await onChat(context(f.envB, {
    body: { message: "read job_a111111111111111" }, headers: humanHeaders(f.sessionB),
    deps: { adapterFactory: () => double }
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assertNoSentinels(JSON.stringify(body), "cross-owner chat reply");
  assertNoSentinels(JSON.stringify(double.calls), "cross-owner model context");
  assert.equal(body.tool_activity[0].status, "error");
  assert.equal(body.tool_activity[0].error.code, "result_access_denied");
  assert.equal(f.records.length, 0);
});

test("4 operator token alone permits only the public text-chat surface", async () => {
  const f = await setup();
  const double = chatDouble({ text: "Public guidance only." });
  const response = await onChat(context(f.envA, {
    body: { message: "hello" }, headers: AGENT_HEADER, deps: { adapterFactory: () => double }
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply, "Public guidance only.");
  assert.deepEqual(double.calls[0].request.tools.map((tool) => tool.function.name), [
  "sequence-stats.validate", "sequence-stats.profile",
  "microbiome-16s.blast-parse", "microbiome-16s.taxonomy", "phylogenetics.validate",
  "protein.validate",
  "workflow.16s-handoff", "workflow.phylo-handoff", "workflow.microbiome-handoff", "workflow.protein-handoff", "site.open_tool",
  "literature.search", "literature.get", "protein.uniprot", "protein.interpro", "structure.alphafold",
  "structure.pdb", "pathway.reactome", "gene.ensembl", "variant.ensembl", "target.open_targets", "drug.open_targets", "ncbi.entrez",
  "alignment.mafft", "alignment.mafft_status", "alignment.mafft_result", "web.search", "web.read"
]);
  assert.equal(f.records.length, 0);
});

test("5 expired/invalid cookies fall back to public text chat, never private tools", async () => {
  const f = await setup();
  const double = chatDouble();
  const response = await onChat(context(f.envA, {
    body: { message: "hello" }, headers: { cookie: "better-auth.session_token=expired-m7211" },
    deps: { adapterFactory: () => double }
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).generated, true);
  assert.equal(double.calls.length, 1);
  assert.deepEqual(double.calls[0].request.tools.map((tool) => tool.function.name), [
  "sequence-stats.validate", "sequence-stats.profile",
  "microbiome-16s.blast-parse", "microbiome-16s.taxonomy", "phylogenetics.validate",
  "protein.validate",
  "workflow.16s-handoff", "workflow.phylo-handoff", "workflow.microbiome-handoff", "workflow.protein-handoff", "site.open_tool",
  "literature.search", "literature.get", "protein.uniprot", "protein.interpro", "structure.alphafold",
  "structure.pdb", "pathway.reactome", "gene.ensembl", "variant.ensembl", "target.open_targets", "drug.open_targets", "ncbi.entrez",
  "alignment.mafft", "alignment.mafft_status", "alignment.mafft_result", "web.search", "web.read"
]);
});

// ---------------------------------------------------------------------------
// 6-11: independent tool-level authorization
// ---------------------------------------------------------------------------

test("6 anonymous direct tool execution (no verified context) is denied", async () => {
  const f = await setup();
  for (const [tool, args] of [
    ["microbiome.get_result", { run_id: RUN_MICRO_A }],
    ["protein.get_result", { run_id: RUN_PROTEIN_A }],
    ["protein.get_domain_details", { run_id: RUN_PROTEIN_A, accession: SENTINEL.accession }]
  ]) {
    const result = await executeTool(tool, args, { env: f.envA });
    assert.equal(result.ok, false, tool);
    assert.equal(result.error.code, "result_access_denied", tool);
    assertNoSentinels(JSON.stringify(result), `anonymous ${tool}`);
  }
});

test("7 owner direct tool execution returns genuine stored fixture values", async () => {
  const f = await setup();
  const contextA = toolContextFor(f.envA, f.sessionA);
  const micro = await executeTool("microbiome.get_result", { run_id: RUN_MICRO_A }, { env: f.envA, context: contextA });
  assert.equal(micro.ok, true);
  assert.equal(micro.output.result.synthetic_marker, SENTINEL.micro);
  const protein = await executeTool("protein.get_result", { run_id: RUN_PROTEIN_A }, { env: f.envA, context: contextA });
  assert.equal(protein.ok, true);
  assert.equal(protein.output.result.synthetic_marker, SENTINEL.protein);
  const details = await executeTool("protein.get_domain_details",
    { run_id: RUN_PROTEIN_A, accession: SENTINEL.accession }, { env: f.envA, context: contextA });
  assert.equal(details.ok, true);
  assert.ok(JSON.stringify(details.output.details).includes(SENTINEL.accession));
});

test("8 cross-owner microbiome result retrieval is denied with no result-table read", async () => {
  const f = await setup();
  const before = f.state.calls.length;
  const contextB = toolContextFor(f.envB, f.sessionB);
  const result = await executeTool("microbiome.get_result", { run_id: RUN_MICRO_A }, { env: f.envB, context: contextB });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "result_access_denied");
  assertNoSentinels(JSON.stringify(result), "cross-owner microbiome denial");
  // The ownership row was read (authorization), but the RESULT table was not.
  const reads = f.state.calls.slice(before).filter((call) => call.sql === SQL.getMicrobiomeRunByPublicId);
  assert.equal(reads.length, 0);
});

test("9 cross-owner protein result retrieval is denied with no result-table read", async () => {
  const f = await setup();
  const contextB = toolContextFor(f.envB, f.sessionB);
  for (const [tool, args] of [
    ["protein.get_result", { run_id: RUN_PROTEIN_A }],
    ["protein.get_domain_details", { run_id: RUN_PROTEIN_A, accession: SENTINEL.accession }]
  ]) {
    const before = f.state.calls.length;
    const result = await executeTool(tool, args, { env: f.envB, context: contextB });
    assert.equal(result.ok, false, tool);
    assert.equal(result.error.code, "result_access_denied", tool);
    assertNoSentinels(JSON.stringify(result), `cross-owner ${tool}`);
    const reads = f.state.calls.slice(before).filter((call) => call.sql === SQL.getProteinRunByPublicId);
    assert.equal(reads.length, 0, `${tool} read the result table before authorization`);
  }
});

test("10 model-requested result tools: denial never enters model context or final reply", async () => {
  const f = await setup();
  for (const [tool, args] of [
    ["microbiome.get_result", { run_id: RUN_MICRO_A }],
    ["protein.get_result", { run_id: RUN_PROTEIN_A }],
    ["protein.get_domain_details", { run_id: RUN_PROTEIN_A, accession: "IPR000000" }]
  ]) {
    const double = chatDouble({ toolCalls: TOOL_CALL(tool, args) });
    const response = await onChat(context(f.envB, {
      body: { message: "please read the private record" }, headers: humanHeaders(f.sessionB),
      deps: { adapterFactory: () => double }
    }));
    assert.equal(response.status, 200, tool);
    const reply = await response.text();
    assertNoSentinels(reply, `${tool} reply`);
    assertNoSentinels(JSON.stringify(double.calls), `${tool} model context`);
    assert.equal(double.calls.length, 2, tool); // tool round + final round
  }
  assert.equal(f.records.length, 0);
});

test("11 authorization precedes every result-table read (DB call instrumentation)", async () => {
  const f = await setup();
  const contextB = toolContextFor(f.envB, f.sessionB);
  const result = await authorizeStoredResultAccess({ context: contextB, kind: "protein", runId: RUN_PROTEIN_A });
  assert.ok(result.error, "cross-owner authorization must fail");
  const resultReads = f.state.calls.filter((call) =>
    [SQL.getProteinRunByPublicId, SQL.getMicrobiomeRunByPublicId].includes(call.sql));
  assert.equal(resultReads.length, 0);
  // Authoritative owner relations WERE consulted, and only then denied.
  assert.ok(f.state.calls.some((call) => call.sql === SQL.getJob));
  assert.ok(f.state.calls.some((call) => call.sql === SQL.getProjectOwnerById));
  // Protein ownership MUST NOT consult the M7.16B microbiome ownership index.
  assert.equal(f.state.calls.some((call) => call.sql === SQL.getMicrobiomeOwnership), false);
});

// ---------------------------------------------------------------------------
// 12-15: provider-disabled behaviour, public demo, existence oracle, discovery
// ---------------------------------------------------------------------------

test("12 public chat makes one text-only model call; private cross-owner tool use remains blocked", async () => {
  const f = await setup();
  const anonymousDouble = chatDouble();
  await onChat(context(f.envA, { body: { message: "hi" }, deps: { adapterFactory: () => anonymousDouble } }));
  assert.equal(anonymousDouble.calls.length, 1);
  assert.deepEqual(anonymousDouble.calls[0].request.tools.map((tool) => tool.function.name), [
  "sequence-stats.validate", "sequence-stats.profile",
  "microbiome-16s.blast-parse", "microbiome-16s.taxonomy", "phylogenetics.validate",
  "protein.validate",
  "workflow.16s-handoff", "workflow.phylo-handoff", "workflow.microbiome-handoff", "workflow.protein-handoff", "site.open_tool",
  "literature.search", "literature.get", "protein.uniprot", "protein.interpro", "structure.alphafold",
  "structure.pdb", "pathway.reactome", "gene.ensembl", "variant.ensembl", "target.open_targets", "drug.open_targets", "ncbi.entrez",
  "alignment.mafft", "alignment.mafft_status", "alignment.mafft_result", "web.search", "web.read"
]);
  const crossDouble = chatDouble({ toolCalls: TOOL_CALL("protein.get_result", { run_id: RUN_PROTEIN_A }) });
  await onChat(context(f.envB, { body: { message: "hi" }, headers: humanHeaders(f.sessionB),
    deps: { adapterFactory: () => crossDouble } }));
  assert.equal(crossDouble.calls.length, 2);
  assertNoSentinels(JSON.stringify(crossDouble.calls), "cross-owner context");
});

test("13 provider-disabled chat: truthful 503, no model call, no outbound request", async () => {
  const f = await setup();
  const env = { ...f.envA, NINEROUTER_ENABLED: "false" };
  const double = chatDouble({ envFlag: env });
  const response = await onChat(context(env, {
    body: { message: "hello" }, headers: humanHeaders(f.sessionA),
    deps: { adapterFactory: () => double }
  }));
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.reason, "no_enabled_llm_provider");
  assert.equal(body.generated, false);
  assert.equal(Object.hasOwn(body, "reply"), false);
  assert.equal(double.calls.length, 0);
  assert.equal(f.records.length, 0);
});

test("14 zero outbound requests when provider is disabled (recording fetch)", async () => {
  const f = await setup();
  const env = { ...f.envA, NINEROUTER_ENABLED: "false" };
  await onChat(context(env, { body: { message: "hello" }, headers: humanHeaders(f.sessionA) }));
  assert.deepEqual(f.records, []);
});

test("15 public demo boundaries: stored is_demo=1 row grants only the literal demo result", async () => {
  const f = await setup();
  const contextA = toolContextFor(f.envA, f.sessionA);
  const demo = await executeTool("microbiome.get_result", { run_id: DEMO_RUN }, { env: f.envA, context: contextA });
  assert.equal(demo.ok, true);
  assert.equal(demo.output.result.synthetic_marker, SENTINEL.demo);
  // The demo id is NOT a protein result.
  const proteinDemo = await executeTool("protein.get_result", { run_id: DEMO_RUN }, { env: f.envA, context: contextA });
  assert.equal(proteinDemo.ok, false);
  assert.equal(proteinDemo.error.code, "result_access_denied");
  // A literal demo id WITHOUT the stored is_demo=1 row grants nothing.
  const { db, state } = createFakeD1AI(seedRows(f.sessionA.owner, f.sessionB.owner, 0));
  const env = { ...f.envA, AI_DB: db };
  const noRowContext = toolContextFor(env, f.sessionA);
  const noRow = await executeTool("microbiome.get_result", { run_id: DEMO_RUN }, { env, context: noRowContext });
  assert.equal(noRow.ok, false);
  assert.equal(noRow.error.code, "result_access_denied");
  assert.equal(state.calls.some((call) => call.sql === SQL.getMicrobiomeRunByPublicId), false);
});

test("16 anonymous run-existence oracle: private and unknown ids return byte-identical 401", async () => {
  const f = await setup();
  const probe = async (runId) => {
    const response = await onInterpret(context(f.envA, {
      path: "/api/assistant/interpret", body: { run_id: runId }
    }));
    return { status: response.status, text: await response.text() };
  };
  const privateRun = await probe(RUN_MICRO_A);
  const unknownRun = await probe(UNKNOWN_RUN);
  assert.equal(privateRun.status, 401);
  assert.equal(unknownRun.status, 401);
  assert.equal(privateRun.text, unknownRun.text);
  assert.match(privateRun.text, /sign_in_required/);
  assertNoSentinels(privateRun.text, "anonymous interpret denial");
  // Authenticated owner keeps the truthful gate result.
  const owner = await onInterpret(context(f.envA, {
    path: "/api/assistant/interpret", body: { run_id: RUN_MICRO_A }, headers: humanHeaders(f.sessionA)
  }));
  assert.equal(owner.status, 200);
});

test("17 provider discovery: anonymous callers get static, safe catalog and zero live discovery", async () => {
  const f = await setup();
  const runs = [
    [onProviders, context(f.envA, { method: "GET", path: "/api/providers" })],
    [onProviderDetail, context(f.envA, { method: "GET", path: "/api/providers/ninerouter",
      headers: {}, deps: {} })],
    [onProviderCapabilities, context(f.envA, { method: "GET", path: "/api/providers/ninerouter/capabilities" })],
    [onProviderLimits, context(f.envA, { method: "GET", path: "/api/providers/galaxy/limits" })],
    [onProviderUsage, context(f.envA, { method: "GET", path: "/api/providers/usage" })]
  ];
  for (const [handler, ctx] of runs) {
    if (ctx.params === undefined) ctx.params = {};
    if (handler === onProviderDetail || handler === onProviderCapabilities || handler === onProviderLimits) {
      ctx.params.id = ctx.request.url.includes("galaxy") ? "galaxy" : "ninerouter";
    }
    const response = await handler(ctx);
    assert.equal(response.status, 200);
    const body = await response.json();
    const wire = JSON.stringify(body);
    assert.equal(body.discovery_performed, false, wire);
    assert.ok(wire.includes("Public capability view"), wire);
    assertNoSentinels(wire, "provider discovery");
    // No enabled flag or equivalent enabled-state indicator is disclosed.
    const hasEnabled = (value) => {
      if (Array.isArray(value)) return value.some(hasEnabled);
      if (!value || typeof value !== "object") return false;
      return Object.hasOwn(value, "enabled")
        || (typeof value.availability === "string" && ["disabled", "available", "degraded"].includes(value.availability))
        || Object.values(value).some(hasEnabled);
    };
    assert.equal(hasEnabled(body), false, `anonymous discovery leaked enabled state: ${wire}`);
    for (const forbidden of ["mock-key-only-for-tests", "router.invalid", "discovered_at", "health_check", "alerts"]) {
      assert.equal(wire.includes(forbidden), false, `provider discovery leaked ${forbidden}`);
    }
  }
  assert.deepEqual(f.records, [], "anonymous discovery triggered outbound fetch");
});

test("18 client-supplied identity fields never override the verified session owner", async () => {
  const f = await setup();
  const contextA = toolContextFor(f.envA, f.sessionA);
  const result = await executeTool("microbiome.get_result", {
    run_id: RUN_MICRO_A, owner: f.sessionB.owner, researcher_id: "other-researcher"
  }, { env: f.envA, context: contextA });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "invalid_arguments");
  assert.equal(Object.isFrozen(contextA), true);
  assert.equal(contextA.principalKind, "human");
  assert.equal(contextA.owner, f.sessionA.owner);
  assert.match(contextA.requestId, /^req_/);
});

test("19 forged/plain context objects are rejected by the tool-level gate", async () => {
  const f = await setup();
  const forged = { owner: f.sessionA.owner, principalKind: "human", requestId: "req_forged",
    request: new Request(`${ORIGIN}/x`), env: f.envA };
  const result = await executeTool("protein.get_result", { run_id: RUN_PROTEIN_A },
    { env: f.envA, context: forged });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "result_access_denied");
  const direct = await authorizeStoredResultAccess({ context: forged, kind: "microbiome", runId: RUN_MICRO_A });
  assert.ok(direct.error);
});

test("20 protein annotate from chat never replays a stored result by MD5 (behavioral)", async () => {
  const f = await setup();
  const md5Key = parseProteinFasta(PROTEIN_FASTA).records.map((record) => String(record.md5).toUpperCase()).join(",");
  const { db, state } = createFakeD1AI({
    protein_runs: [{ public_id: RUN_PROTEIN_A, md5: md5Key, route: "precomputed", provider_job_id: null,
      state: "succeeded", result_json: JSON.stringify({ route_label: "precomputed_reference_annotation",
        synthetic_marker: SENTINEL.protein, proteins: [] }), created_at: iso(), completed_at: iso() }]
  });
  const env = { ...f.envA, AI_DB: db };
  const contextA = toolContextFor(env, f.sessionA);
  assert.ok(await getRow(getDb(env), SQL.getProteinRunByPublicId, [RUN_PROTEIN_A]));
  const result = await executeProteinTool("protein.annotate",
    { route: "precomputed", mode: "fasta", fasta_text: PROTEIN_FASTA },
    { env, context: contextA, fetch: proteinFetch });
  assert.equal(result.ok, true, JSON.stringify(result.error ?? {}));
  // Fresh public evidence was computed; the stored sentinel was NOT replayed.
  assert.equal(JSON.stringify(result).includes(SENTINEL.protein), false);
  // The MD5 dedupe reader was never called from the chat tool path.
  assert.equal(state.calls.some((call) => call.sql === SQL.getProteinRunsByMd5AndRoute), false);
});

test("21 genuinely persisted protein run is readable by its owner and denied to others", async () => {
  const f = await setup();
  const { db, state } = createFakeD1AI();
  const envA = { ...f.envA, AI_DB: db };
  const envB = { ...f.envB, AI_DB: db };
  let counter = 1;
  const idFactory = (kind) => `${kind}_${(counter++).toString(16).padStart(16, "0")}`;
  const created = await (await handleAnnotate(new Request(`${ORIGIN}/api/ai/workflows/protein/annotate`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "fasta", fasta_text: PROTEIN_FASTA })
  }), envA, { fetchImpl: proteinFetch, idFactory,
    owner: f.sessionA.owner, principalKind: "human" })).json();
  assert.match(created.run_id, /^job_[0-9a-f]{16}$/);
  // Owner-bearing server-side rows really exist; no hand-seeded ownership.
  assert.ok(await getRow(db, SQL.getDataset, [`ds_${created.run_id.slice(4)}`]));
  assert.ok(await getRow(db, SQL.getAiRequest, [`req_${created.run_id.slice(4)}`]));
  const ownerRead = await executeTool("protein.get_result", { run_id: created.run_id },
    { env: envA, context: toolContextFor(envA, f.sessionA) });
  assert.equal(ownerRead.ok, true, JSON.stringify(ownerRead.error ?? {}));
  assert.equal(ownerRead.output.result.route_label, "precomputed_reference_annotation");
  const crossRead = await executeTool("protein.get_result", { run_id: created.run_id },
    { env: envB, context: toolContextFor(envB, f.sessionB) });
  assert.equal(crossRead.ok, false);
  assert.equal(crossRead.error.code, "result_access_denied");
  // Protein authorization never consulted the microbiome ownership index.
  assert.equal(state.calls.some((call) => call.sql === SQL.getMicrobiomeOwnership), false);
});

test("22 auth-store/D1 fault falls back to text-only public chat; invalid/expired cookie stays anonymous", async () => {
  const f = await setup();
  const verifiedRequest = new Request(`${ORIGIN}/api/assistant/chat`, { headers: humanHeaders(f.sessionA) });
  assert.ok((await getSession(verifiedRequest, f.envA))?.user?.id);
  const brokenDb = { prepare() { throw new Error("D1_ERROR: database unavailable"); } };
  const fault = await getSession(verifiedRequest, { ...f.envA, BLAST_DB: brokenDb });
  assert.deepEqual(fault, { error: AUTH_UNCONFIGURED });
  const invalid = await getSession(new Request(`${ORIGIN}/x`, {
    headers: { cookie: "better-auth.session_token=expired-m7211" }
  }), f.envA);
  assert.equal(invalid, null);
  const chat = await onChat(context({ ...f.envA, BLAST_DB: brokenDb }, {
    body: { message: "hello" }, headers: humanHeaders(f.sessionA)
  }));
  assert.equal(chat.status, 502);
  assert.deepEqual((await chat.json()).tool_activity ?? [], []);
});

test("23 anonymous orchestration status makes zero adapter/fetch calls with a distinct reason", async () => {
  const f = await setup();
  let adapterCalls = 0;
  let modelCalls = 0;
  const double = chatDouble();
  const originalModels = double.models.bind(double);
  double.models = async (...args) => { modelCalls += 1; return originalModels(...args); };
  const opts = { method: "GET", path: "/api/assistant/orchestration/status",
    deps: { adapterFactory: () => { adapterCalls += 1; return double; } } };
  const anonymous = await onOrchestrationStatus(context(f.envA, opts));
  assert.equal(anonymous.status, 200);
  const body = await anonymous.json();
  assert.equal(body.reason, "human_session_required");
  assert.equal(body.available, false);
  assert.equal(adapterCalls, 0);
  assert.equal(modelCalls, 0);
  assert.deepEqual(f.records, []);
  const operatorOnly = await onOrchestrationStatus(context(f.envA, { ...opts, headers: AGENT_HEADER }));
  assert.equal((await operatorOnly.json()).reason, "human_session_required");
  assert.equal(adapterCalls, 0);
  assert.equal(modelCalls, 0);
  const human = await onOrchestrationStatus(context(f.envA, { ...opts, headers: humanHeaders(f.sessionA) }));
  assert.equal((await human.json()).available, true);
  assert.equal(adapterCalls, 1); // only the verified human reaches the adapter
  assert.equal(modelCalls, 1);
  assert.deepEqual(f.records, []);
});

test("24 anonymous DISABLED-provider endpoints: neutral static payload, no enabled-state, zero egress", async () => {
  const f = await setup();
  const env = { ...f.envA, GALAXY_ENABLED: "false", SMARTSBIO_ENABLED: "false", NINEROUTER_ENABLED: "false" };
  const cases = [
    [onProviderDetail, "/api/providers/galaxy", "galaxy"],
    [onProviderCapabilities, "/api/providers/galaxy/capabilities", "galaxy"],
    [onProviderLimits, "/api/providers/galaxy/limits", "galaxy"]
  ];
  for (const [handler, path, id] of cases) {
    const ctx = context(env, { method: "GET", path });
    ctx.params = { id };
    const response = await handler(ctx);
    assert.equal(response.status, 200, path);
    const text = await response.clone().text();
    const body = JSON.parse(text);
    assert.equal(body.discovery_performed, false, path);
    assert.ok(text.includes("Public capability view"), path);
    assert.equal(text.includes("feature_flag_disabled"), false, path);
    assert.equal(text.includes("enabled"), false, path);
    assert.equal(response.headers.get("X-Error-Detail"), null, path);
    assert.equal(response.headers.get("X-Provider"), null, path);
    // Verified humans keep the existing truthful 403 flag-disabled response.
    const humanCtx = context(env, { method: "GET", path, headers: humanHeaders(f.sessionA) });
    humanCtx.params = { id };
    const humanResponse = await handler(humanCtx);
    assert.equal(humanResponse.status, 403, path);
    assert.match(humanResponse.headers.get("X-Error-Detail") ?? "", /feature_flag_disabled/, path);
  }
  assert.deepEqual(f.records, [], "anonymous disabled-provider probes triggered outbound fetch");
});

test("25 anonymous visitors can inspect public model availability without private tools", async () => {
  const f = await setup();
  const double = chatDouble({ envFlag: f.envA });
  const response = await onStatus(context(f.envA, {
    method: "GET", path: "/api/assistant/status", deps: { adapterFactory: () => double }
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reason, "connection_failed");
  assert.equal(body.enabled, true);
  assert.equal(body.configured, true);
  assert.equal(body.notice, UNAVAILABLE_NOTICE);
  assert.equal(double.calls.filter((call) => call.kind === "models").length, 0,
    "the unused adapter double is not invoked");
  assert.ok(f.records.length > 0, "public status may check 9Router model availability");
  assert.ok(f.records.every(([url]) => new URL(String(url)).pathname === "/v1/models"),
    "anonymous status can only request public model metadata, never chat or private tool data");
});
