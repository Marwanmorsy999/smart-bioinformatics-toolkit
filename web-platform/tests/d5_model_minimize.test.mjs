// D5 model-facing data minimization. MODEL-facing tool outputs are minimized;
// human-facing endpoints/exports read the same stored rows UNCHANGED. No
// check is weakened: authorization (authorizeStoredResultAccess) still runs
// BEFORE any result read; evidence_status / validated:false are untouched;
// nothing is fabricated. Offline; no real provider is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { sanitizeForModel, minimizeSequenceStatsValidation } from "../functions/api/assistant/_model-minimize.js";
import { executeProteinTool } from "../functions/api/assistant/protein-tools.js";
import { executeMicrobiomeTool } from "../functions/api/assistant/microbiome-tools.js";
import { executeTool } from "../functions/api/assistant/tools.js";
import { handleAnnotate, handleResult as handleProteinResult } from "../functions/api/protein/workflow.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { createToolContext } from "../functions/api/assistant/_tool-security.js";
import { humanSession, humanHeaders } from "./helpers/human-session.js";

const FORBIDDEN = ["fasta_text", "metadata_text", "raw_provider_response", "storage_ref"];

// --------------------------------------------------------------------------
// sanitizeForModel unit guarantees
// --------------------------------------------------------------------------

test("D5 sanitizeForModel strips raw inputs, provider internals, storage, owner, private, tokens, credential URLs; caps size", () => {
  const dirty = {
    run_id: "job_0123456789abcdef",
    status: "succeeded",
    route_label: "precomputed_reference_annotation",
    input: { fasta_text: ">x\nACGTSECRET", reads_text: "READS", barcodes_text: "BARCODES", metadata_text: "META" },
    fasta_text: ">x\nACGTSECRET",
    metadata_text: "sample\tgroup",
    reads_text: "READS",
    barcodes_text: "BARCODES",
    fasta: ">x\nACGTSECRET",
    raw_provider_response: { huge: "PROVIDER_RAW" },
    storage_ref: "galaxy:dataset_123",
    storage_refs: ["galaxy:x", "private:y"],
    owner: "usr_secret_owner",
    private: { ref: "private:secret" },
    token: "tk_secret",
    tokens: ["tk_a", "tk_b"],
    access_token: "at_secret",
    api_key: "sk-secret",
    authorization: "Bearer abc.def.ghi",
    provider_url: "https://user:pass@provider.example.test/results?api_key=zzz",
    signed_url: "https://provider.example.test/x?token=zzz&expires=1",
    galaxy_ref: "galaxy:hda_9",
    nested: { deep: { storage_ref: "galaxy:zzz", owner: "usr_x", keep: "ok", note: "Bearer abcdef12345678" } },
    list: ["galaxy:ref", "private:ref", "ok", 1, true, null],
    big_string: "x".repeat(99999),
    big_array: Array.from({ length: 500 }, (_, i) => i),
    // bounded scalars + provenance ids retained
    md5: "c133dfce69f606f20865e9008199f852",
    input_sha256: "a".repeat(64),
    provider_job_id: "iprscan6-FIXTURE-1",
    plan_id: "plan_0123456789abcdef",
    evidence_status: "unverified",
    validated: false
  };
  const out = sanitizeForModel(dirty);
  const wire = JSON.stringify(out);

  // forbidden keys removed at every depth
  for (const key of [...FORBIDDEN, "owner", "private", "token", "tokens", "access_token",
    "api_key", "authorization", "storage_refs", "galaxy_ref", "fasta"]) {
    assert.equal(Object.hasOwn(out, key), false, `top-level ${key}`);
  }
  assert.equal(Object.hasOwn(out.input ?? {}, "fasta_text"), false);
  assert.equal(Object.hasOwn(out.input ?? {}, "reads_text"), false);
  assert.equal(Object.hasOwn(out.input ?? {}, "barcodes_text"), false);
  assert.equal(Object.hasOwn(out.input ?? {}, "metadata_text"), false);
  assert.equal(Object.hasOwn(out.nested.deep, "storage_ref"), false);
  assert.equal(Object.hasOwn(out.nested.deep, "owner"), false);
  // secret-ish strings removed/redacted; `galaxy:`/`private` refs not forwarded
  for (const secret of ["ACGTSECRET", "PROVIDER_RAW", "tk_secret", "sk-secret", "user:pass",
    "api_key=zzz", "token=zzz", "galaxy:", "private:", "usr_secret_owner", "abcdef12345678",
    "galaxy:dataset_123", "galaxy:ref", "private:ref"]) {
    assert.equal(wire.includes(secret), false, `leaked ${secret}`);
  }
  // bounded scalars + provenance ids preserved; nothing invented
  assert.equal(out.run_id, "job_0123456789abcdef");
  assert.equal(out.status, "succeeded");
  assert.equal(out.route_label, "precomputed_reference_annotation");
  assert.equal(out.md5, "c133dfce69f606f20865e9008199f852");
  assert.equal(out.input_sha256, "a".repeat(64));
  assert.equal(out.provider_job_id, "iprscan6-FIXTURE-1");
  assert.equal(out.plan_id, "plan_0123456789abcdef");
  assert.equal(out.evidence_status, "unverified");
  assert.equal(out.validated, false);
  assert.equal(out.nested.deep.keep, "ok");
  // size capped
  assert.ok(out.big_string.length <= 2000 + "[truncated]".length);
  assert.ok(out.big_array.length <= 200);
  assert.ok(wire.length <= 60000);
});

test("D5 sanitizeForModel caps total serialized size", () => {
  const huge = { items: Array.from({ length: 200 }, () => ({ blob: "z".repeat(500) })) };
  const wire = JSON.stringify(sanitizeForModel(huge));
  assert.ok(wire.length <= 60000 + 200, `size ${wire.length}`);
});

// --------------------------------------------------------------------------
// sequence-stats.validate / profile (model-facing): no raw `sequence`
// --------------------------------------------------------------------------

test("D5 sequence-stats.validate/profile exclude raw sequence; bounded scalars kept; pure validator unchanged", async () => {
  const fasta = ">s1\nACGTACGTACGTN\n>s2\nACGTZ\n";
  const SECRET_SEQ = "ACGTACGTACGTN";
  for (const name of ["sequence-stats.validate", "sequence-stats.profile"]) {
    const result = await executeTool(name, { sequence_type: "dna", dataset_id: "ds_0123456789abcdef",
      filename: "x.fasta", fasta_text: fasta });
    assert.equal(result.ok, true, name);
    const wire = JSON.stringify(result.output) + JSON.stringify(result.result_card);
    assert.equal(wire.includes(SECRET_SEQ), false, `${name} leaked raw sequence`);
    const rec = result.output.validation.records[0];
    assert.deepEqual(Object.keys(rec).sort(), ["ambiguous", "errors", "id", "length", "valid", "warnings"].sort());
    assert.equal(rec.id, "s1");
    assert.equal(rec.length, 13);
    assert.equal(rec.valid, true);
    assert.equal(typeof rec.ambiguous, "number");
    assert.ok(Array.isArray(rec.warnings) && Array.isArray(rec.errors));
    assert.equal(Object.hasOwn(rec, "sequence"), false);
    // no fasta_text echoed back to the model
    assert.equal(wire.includes("fasta_text"), false);
    assert.equal(wire.includes("ACGTACGTACGTN"), false);
  }
  // pure local validator function unchanged for human/local callers
  const { validateFasta } = await import("../public/js/fasta.js");
  const local = validateFasta(fasta, "dna");
  assert.ok(Object.hasOwn(local.records[0], "sequence"));
  assert.equal(local.records[0].sequence, SECRET_SEQ);
  // and minimizeSequenceStatsValidation is a separate model-facing projection
  const minimized = minimizeSequenceStatsValidation(local);
  assert.equal(Object.hasOwn(minimized.records[0], "sequence"), false);
  assert.equal(Object.hasOwn(local.records[0], "sequence"), true);
});

// --------------------------------------------------------------------------
// protein.get_result / protein.annotate (model-facing) vs human result
// --------------------------------------------------------------------------

function genuineFetch(url) {
  const u = String(url);
  const base = new URL("file:///x/");
  void base;
  if (u.includes("rest.uniprot.org")) return new Response(JSON.stringify(UNIPROT));
  if (u.includes("interpro/api/protein")) return new Response(JSON.stringify(INTERPRO));
  if (u.includes("/matches/api/matches/")) return new Response(JSON.stringify(MATCHES));
  if (u.includes("/entry/interpro/IPR")) return new Response(JSON.stringify({ metadata: { go_terms: [] } }));
  return new Response("{}", { status: 404 });
}

const FASTA = readFileSync(new URL("./fixtures/m7_13_protein/P04637.fasta", import.meta.url), "utf8");
const MATCHES = JSON.parse(readFileSync(new URL("./fixtures/m7_13_protein/matches-P04637.json", import.meta.url), "utf8"));
const UNIPROT = JSON.parse(readFileSync(new URL("./fixtures/m7_13_protein/uniprot-P04637.json", import.meta.url), "utf8"));
const INTERPRO = JSON.parse(readFileSync(new URL("./fixtures/m7_13_protein/interpro-protein-P04637.json", import.meta.url), "utf8"));

let counter = 1;
const idFactory = (kind) => `${kind}_${(counter++).toString(16).padStart(16, "0")}`;

test("D5 protein.annotate does not forward raw_provider_response; stored result keeps it for human/export", async () => {
  const { db } = createFakeD1AI();
  const env = mockAIEnv(db);
  const result = await executeTool("protein.annotate", { route: "precomputed", mode: "fasta", fasta_text: FASTA },
    { env, fetch: genuineFetch });
  assert.equal(result.ok, true);
  const wire = JSON.stringify(result.output);
  assert.equal(wire.includes("raw_provider_response"), false);
  assert.equal(Object.hasOwn(result.output.result.body, "raw_provider_response"), false);
  assert.equal(Object.hasOwn(result.output.result.body.proteins?.[0] ?? {}, "raw_provider_response"), false);
  // scientific annotation preserved
  assert.equal(result.output.result.body.proteins[0].annotation.features.length, 32);
  assert.equal(result.output.result.body.route_label, "precomputed_reference_annotation");
  assert.equal(wire.includes(FASTA.slice(0, 40)), false, "raw FASTA input not echoed");
});

test("D5 protein.get_result strips fasta_text/raw_provider_response/storage_ref/owner/tokens; human result unchanged", async () => {
  const { db } = createFakeD1AI();
  const env = mockAIEnv(db);
  const session = await humanSession(env, { origin: "https://d5.test", label: "d5-owner" });
  const request = new Request("https://d5.test/api/assistant/chat", { method: "POST",
    headers: { "Content-Type": "application/json", ...humanHeaders(session) } });
  const context = createToolContext(request, env, { kind: "human", owner: session.owner, userId: session.userId });

  // create a genuine persisted run (stores raw input + raw provider response)
  const annotateReq = new Request("https://worker.internal/api/ai/workflows/protein/annotate", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "fasta", fasta_text: FASTA })
  });
  const created = await (await handleAnnotate(annotateReq, env, { fetchImpl: genuineFetch, idFactory,
    owner: session.owner, principalKind: "human" })).json();
  const runId = created.run_id;
  assert.ok(runId);

  // ---- MODEL-facing protein.get_result ----
  const model = await executeProteinTool("protein.get_result", { run_id: runId }, { env, context });
  assert.equal(model.ok, true, JSON.stringify(model.error));
  const wire = JSON.stringify(model.output.result);
  for (const key of FORBIDDEN) assert.equal(wire.includes(`"${key}"`), false, `model leaked key ${key}`);
  for (const key of ["fasta_text", "raw_provider_response", "storage_ref", "owner"]) {
    assert.equal(Object.hasOwn(model.output.result, key), false, key);
    assert.equal(Object.hasOwn(model.output.result.input ?? {}, key), false, `input.${key}`);
  }
  assert.equal(model.output.result.proteins[0].raw_provider_response, undefined);
  // raw FASTA input not echoed to model
  assert.equal(wire.includes(FASTA.slice(0, 40)), false);
  // bounded scalars + provenance ids + route/status + annotation summary kept
  assert.equal(model.output.result.route_label, "precomputed_reference_annotation");
  assert.equal(model.output.result.status, "succeeded");
  assert.equal(model.output.result.run_id, runId);
  assert.ok(model.output.result.input_sha256);
  assert.equal(model.output.result.proteins[0].annotation.features.length, 32);
  assert.ok(model.output.result.proteins[0].md5);
  // model output is size-capped
  assert.ok(JSON.stringify(model).length < 120000);
  // ownership checks intact
  const denied = await executeProteinTool("protein.get_result", { run_id: runId }, { env, context: null });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "result_access_denied");

  // ---- HUMAN-facing /api/.../protein/result (handleResult) UNCHANGED ----
  const human = await handleProteinResult(
    new Request(`https://d5.test/api/ai/workflows/protein/result?run_id=${encodeURIComponent(runId)}`), env);
  assert.equal(human.status, 200);
  const humanBody = await human.json();
  // raw provider response + raw FASTA input retained for human/export
  assert.ok(Object.hasOwn(humanBody.proteins[0], "raw_provider_response"), "human keeps raw_provider_response");
  assert.equal(humanBody.input.fasta_text, FASTA, "human keeps raw fasta_text");
  assert.equal(humanBody.route_label, "precomputed_reference_annotation");
});

// --------------------------------------------------------------------------
// microbiome.get_result (model-facing) vs human result
// --------------------------------------------------------------------------

test("D5 microbiome.get_result strips raw input/storage/galaxy/owner/tokens; keeps summaries + is_demo + execution_mode; human unchanged", async () => {
  const sessionEnv = { BLAST_DB: {} };
  const session = await humanSession(sessionEnv, { origin: "https://d5-mb.test", label: "d5-mb-owner" });
  const RUN = "job_aaaaaaaaaaaaaaaa";
  const stored = {
    workflow_type: "microbiome", run_id: RUN, status: "succeeded", execution_mode: "real", is_demo: false,
    input: { metadata_text: "sample\tgroup\ns1\tA", reads_text: "READS-SECRET", barcodes_text: "BARCODE-SECRET",
      fasta: ">x\nACGTSECRET", reads_filename: "reads.fastq", metadata_filename: "meta.tsv",
      sample_ids: ["s1"], sample_count: 1, reads_sha256: "a".repeat(64) },
    metadata_text: "sample\tgroup", reads_text: "READS-SECRET", barcodes_text: "BARCODE-SECRET", fasta: ">x\nACGTSECRET",
    storage_ref: "galaxy:dataset_999", galaxy_ref: "galaxy:hda_1", owner: "usr_other", token: "tk_secret",
    private: { ref: "private:x" }, secret: "shh",
    provenance: [{ step_id: "taxonomy", provider_job_id: "galaxy-job-1", tool_id: "qiime2", tool_version: "1.0",
      provider_url: "https://user:pass@galaxy.example.test/api/jobs/1?api_key=zzz" }],
    taxonomy: { available: true, classifier: "x", top_taxa: [{ taxon: "Firmicutes", count: 3 }], feature_count: 3 },
    diversity: { alpha: { available: true, samples: [{ sample_id: "s1", shannon: 1.2 }] },
      beta: { available: true, samples: ["s1"], matrix: [[0]] } },
    ordination: { available: true, axes: ["PC1", "PC2"], coordinates: [{ sample_id: "s1", values: { PC1: 0, PC2: 0 } }] },
    exports: [{ name: "taxonomy.tsv", source: "derived", tool_version: "1.0", content: "Feature ID\tTaxon\nx\tFirmicutes\n",
      storage_ref: "galaxy:art_1" }],
    reopen: { ai_run_id: RUN, plan_id: "plan_1", ai_run_url: `/api/ai/runs/${RUN}` }
  };
  const seeded = createFakeD1AI({
    microbiome_runs: [{ public_id: RUN, state: "succeeded", result_json: JSON.stringify(stored) }],
    microbiome_run_ownership: [{ run_id: RUN, owner: session.owner, project_id: null, is_demo: 0 }]
  });
  const toolEnv = { ...mockAIEnv(seeded.db), BLAST_DB: sessionEnv.BLAST_DB,
    AUTH_ENABLED: "true", BETTER_AUTH_SECRET: sessionEnv.BETTER_AUTH_SECRET };
  const request = new Request("https://d5-mb.test/api/assistant/chat", { method: "POST",
    headers: { "Content-Type": "application/json", ...humanHeaders(session) } });
  const context = createToolContext(request, toolEnv, { kind: "human", owner: session.owner, userId: session.userId });
  const deps = { env: toolEnv, context };

  // ---- MODEL-facing microbiome.get_result ----
  const model = await executeMicrobiomeTool("microbiome.get_result", { run_id: RUN }, deps);
  assert.equal(model.ok, true, JSON.stringify(model.error));
  const r = model.output.result;
  const wire = JSON.stringify(r);
  for (const key of [...FORBIDDEN, "owner", "private", "token", "secret", "galaxy_ref"]) {
    assert.equal(Object.hasOwn(r, key), false, `model leaked key ${key}`);
  }
  assert.equal(Object.hasOwn(r.input ?? {}, "metadata_text"), false);
  assert.equal(Object.hasOwn(r.input ?? {}, "reads_text"), false);
  assert.equal(Object.hasOwn(r.input ?? {}, "barcodes_text"), false);
  assert.equal(Object.hasOwn(r.input ?? {}, "fasta"), false);
  assert.equal(Object.hasOwn(r, "metadata_text"), false);
  assert.equal(Object.hasOwn(r, "reads_text"), false);
  assert.equal(Object.hasOwn(r, "barcodes_text"), false);
  assert.equal(Object.hasOwn(r, "fasta"), false);
  for (const secret of ["READS-SECRET", "BARCODE-SECRET", "ACGTSECRET", "sample\tgroup", "tk_secret",
    "galaxy:", "galaxy-job", "usr_other", "user:pass", "api_key=zzz", "private:", "shh"]) {
    // note: `galaxy-job-1` provider id is not a `galaxy:` storage ref; check `galaxy:` refs only
    if (secret === "galaxy-job") continue;
    assert.equal(wire.includes(secret), false, `model leaked ${secret}`);
  }
  assert.equal(wire.includes("galaxy:"), false, "no galaxy: refs");
  // `galaxy-job-1` provider id is provenance, allowed; `galaxy:` storage refs are not
  assert.ok(wire.includes("galaxy-job-1"));
  assert.equal(wire.includes("user:pass"), false);
  // raw export content dropped; export provenance kept
  assert.equal(r.exports?.[0]?.content, undefined);
  assert.equal(r.exports?.[0]?.name, "taxonomy.tsv");
  // kept: run_id, status, bounded scalars, summaries, provenance ids, is_demo, execution_mode
  assert.equal(r.run_id, RUN);
  assert.equal(r.status, "succeeded");
  assert.equal(r.is_demo, false);
  assert.equal(r.execution_mode, "real");
  assert.equal(r.taxonomy.available, true);
  assert.ok(r.diversity.alpha.available);
  assert.ok(r.ordination.available);
  assert.equal(r.reopen.ai_run_id, RUN);
  assert.equal(r.reopen.plan_id, "plan_1");
  assert.equal(r.input.sample_count, 1);
  assert.equal(r.input.reads_filename, "reads.fastq");
  // ownership still enforced
  const denied = await executeMicrobiomeTool("microbiome.get_result", { run_id: RUN },
    { env: toolEnv, context: null });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "result_access_denied");
  // size-capped
  assert.ok(JSON.stringify(model).length < 120000);

  // ---- HUMAN-facing /api/ai/workflows/microbiome/result (engine.handleResult) UNCHANGED ----
  const { handleResult: handleMicrobiomeResult } = await import("../functions/api/ai/workflows/microbiome/engine.js");
  const humanReq = new Request(`https://d5-mb.test/api/ai/workflows/microbiome/result?run_id=${encodeURIComponent(RUN)}`,
    { method: "GET", headers: { ...humanHeaders(session) } });
  const human = await handleMicrobiomeResult(humanReq, toolEnv);
  assert.equal(human.status, 200, await human.clone().text());
  const humanBody = await human.json();
  // raw stored fields retained for human/export; nothing minimized for humans
  assert.equal(humanBody.input.metadata_text, stored.input.metadata_text, "human keeps input.metadata_text");
  assert.equal(humanBody.input.reads_text, "READS-SECRET", "human keeps input.reads_text");
  assert.equal(humanBody.storage_ref, "galaxy:dataset_999", "human keeps storage_ref");
  assert.equal(humanBody.owner, "usr_other", "human keeps stored owner field");
  assert.equal(humanBody.exports?.[0]?.content, stored.exports[0].content, "human keeps export content");
  assert.equal(humanBody.execution_mode, "real");
  assert.equal(humanBody.run_id, RUN);
});
