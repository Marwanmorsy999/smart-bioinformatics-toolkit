import test from "node:test";
import assert from "node:assert/strict";
import { onRequest } from "../functions/api/assistant/workflows/16s/run.js";
import { executeTool } from "../functions/api/assistant/tools.js";
import { createFakeD1, mockEnv, VALID_PAYLOAD } from "./helpers/fake-d1.mjs";

const ORIGIN = "https://worker.example.test";

function request(body, {
  origin = ORIGIN,
  ip = "198.51.100.21",
  method = "POST"
} = {}) {
  return new Request(ORIGIN + "/api/assistant/workflows/16s/run", {
    method,
    headers: {
      Origin: origin,
      "CF-Connecting-IP": ip,
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: method === "POST" ? JSON.stringify(body) : undefined
  });
}

test("16S chat route requires a same-origin request and explicit NCBI transfer confirmation", async () => {
  const first = createFakeD1();
  const env = mockEnv(first.db);
  const crossOrigin = await onRequest({ request: request({
    fasta: VALID_PAYLOAD.fasta, confirm_external_transfer: true
  }, { origin: "https://attacker.example", ip: "198.51.100.31" }), env });
  assert.equal(crossOrigin.status, 403);
  assert.equal(first.state.consents.length, 0);
  assert.equal(first.state.rows.length, 0);

  const unconfirmed = await onRequest({ request: request({
    fasta: VALID_PAYLOAD.fasta, confirm_external_transfer: false
  }, { ip: "198.51.100.32" }), env });
  assert.equal(unconfirmed.status, 403);
  assert.equal((await unconfirmed.json()).code, "external_transfer_confirmation_required");
  assert.equal(first.state.consents.length, 0);
  assert.equal(first.state.rows.length, 0);
});

test("confirmed chat action reuses the single-use BLAST consent and submit path without a real NCBI call in mock mode", async () => {
  const { db, state } = createFakeD1();
  const env = mockEnv(db);
  const response = await onRequest({
    request: request({ fasta: VALID_PAYLOAD.fasta, confirm_external_transfer: true }, { ip: "198.51.100.41" }),
    env
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.match(body.rid, /^MOCK[0-9A-F]{16}$/);
  assert.equal(body.status, "queued");
  assert.equal(body.tool_id, "workflow.16s-run");
  assert.equal(body.execution_location, "worker");
  assert.equal(body.execution_mode, "mock");
  assert.equal(body.transmitted, false);
  assert.match(body.evidence, /no sequence was transmitted/);

  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0].owner, null, "chat-created public RID must remain anonymously readable");
  assert.match(state.rows[0].input_hash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(state.rows).includes("ACGTACGT"), false);

  assert.equal(state.consents.length, 1);
  assert.equal(state.consents[0].used_at !== null, true, "single-use consent is claimed by submit");
  assert.equal(state.consents[0].owner, null);
  assert.equal(JSON.stringify(state.consents).includes("ACGTACGT"), false);

  const actions = state.auditEvents.map((item) => item.action);
  assert.deepEqual(actions.sort(), ["assistant_chat_blast_consent_issued", "blast_egress"].sort());
  const consentAudit = state.auditEvents.find((item) => item.action === "assistant_chat_blast_consent_issued");
  const detail = JSON.parse(consentAudit.detail_json);
  assert.match(detail.input_hash, /^[0-9a-f]{64}$/);
  assert.equal(detail.database, "rRNA_typestrains/16S_ribosomal_RNA");
  assert.equal(detail.program, "blastn");
  assert.equal(detail.grant_source, "explicit_in_chat_action");
  assert.equal(JSON.stringify(state.auditEvents).includes("ACGTACGT"), false);
  assert.equal(JSON.stringify(state.auditEvents).includes(state.consents[0].token), false, "consent tokens must not appear in audit rows");
  assert.equal(JSON.stringify(body).includes("consent_token"), false);
});

test("invalid FASTA is rejected before consent issuance or job submission", async () => {
  const { db, state } = createFakeD1();
  const response = await onRequest({
    request: request({ fasta: ">bad\nACGX\n", confirm_external_transfer: true }, { ip: "198.51.100.51" }),
    env: mockEnv(db)
  });
  assert.equal(response.status, 400);
  assert.equal(state.consents.length, 0);
  assert.equal(state.rows.length, 0);
  assert.equal(state.auditEvents.length, 0);
});

test("resume with the exact public RID is read-only and does not mint or consume another consent", async () => {
  const { db, state } = createFakeD1();
  const env = mockEnv(db);
  const first = await onRequest({
    request: request({ fasta: VALID_PAYLOAD.fasta, confirm_external_transfer: true }, { ip: "198.51.100.61" }),
    env
  });
  const initial = await first.json();
  assert.equal(first.status, 200);
  assert.equal(state.consents.length, 1);
  assert.equal(state.auditEvents.length, 2);

  const resumed = await onRequest({
    request: request({
      fasta: VALID_PAYLOAD.fasta,
      rid: initial.rid,
      confirm_external_transfer: true
    }, { ip: "198.51.100.61" }),
    env
  });
  assert.equal(resumed.status, 200);
  const body = await resumed.json();
  assert.equal(body.rid, initial.rid);
  assert.equal(body.resumed, true);
  assert.equal(body.transmitted, false);
  assert.equal(state.consents.length, 1);
  assert.equal(state.rows.length, 1);
  assert.equal(state.auditEvents.length, 2);
});

test("OPTIONS preflight is supported and other methods cannot submit", async () => {
  const { db, state } = createFakeD1();
  const preflight = await onRequest({
    request: request({}, { method: "OPTIONS", ip: "198.51.100.71" }),
    env: mockEnv(db)
  });
  assert.equal(preflight.status, 204);
  const get = await onRequest({
    request: request({}, { method: "GET", ip: "198.51.100.72" }),
    env: mockEnv(db)
  });
  assert.equal(get.status, 405);
  assert.equal(state.consents.length, 0);
  assert.equal(state.rows.length, 0);
});


test("chat-only BLAST parser accepts bounded retrieved TSV without a dataset or local BLAST database", async () => {
  const tsv = [
    ["query_1", "AB123", "1234", "Test species", "99.9", "1400", "1", "1400", "1400", "0", "2500"].join("\t"),
    ["query_1", "CD456", "5678", "Another test species", "98.7", "1390", "1", "1390", "1400", "1e-80", "2200"].join("\t")
  ].join("\n");
  const parsed = await executeTool("microbiome-16s.blast-parse", {
    tsv_text: tsv, schema: "extended", filename: "ncbi-results.tsv"
  }, { env: {} });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.tool_id, "microbiome-16s.blast-parse");
  assert.equal(parsed.execution_location, "worker");
  assert.equal(parsed.result_card.status, "valid");
  assert.equal(parsed.output.summary.parsed_rows, 2);
  assert.equal(parsed.artifacts[0].mime_type, "text/csv");

  const taxonomy = await executeTool("microbiome-16s.taxonomy", {
    tsv_text: tsv, schema: "extended"
  }, { env: {} });
  assert.equal(taxonomy.ok, true);
  assert.equal(taxonomy.tool_id, "microbiome-16s.taxonomy");
  assert.equal(taxonomy.execution_location, "worker");
  assert.equal(taxonomy.result_card.status, "valid");
  assert.equal(taxonomy.output.summary.total_queries, 1);
  assert.equal(taxonomy.output.taxonomy_mapping.loaded, false);
  assert.match(taxonomy.output.taxonomy_mapping.note, /No taxonomy lineage map/);
  assert.equal(taxonomy.output.ncbi_reported_best_hits[0].accession, "AB123");
  assert.equal(taxonomy.output.ncbi_reported_best_hits[0].ncbi_taxids, "1234");
  assert.equal(taxonomy.output.ncbi_reported_best_hits[0].ncbi_scientific_names, "Test species");
});

test("chat-only BLAST parser rejects oversized TSV and unsupported fields before parsing", async () => {
  const oversized = await executeTool("microbiome-16s.taxonomy", {
    tsv_text: "x".repeat(65537), schema: "auto"
  }, { env: {} });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.error.code, "invalid_arguments");
  assert.match(oversized.error.message, /65,536-character/);

  const extra = await executeTool("microbiome-16s.blast-parse", {
    tsv_text: "valid", schema: "auto", local_database: "/secret/path"
  }, { env: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.error.code, "invalid_arguments");
  assert.match(extra.error.message, /unsupported argument/);
});


test("16S chat handoff prepares browser-local FASTA and describes the explicit in-chat transfer action", async () => {
  const fasta = ">query_16s\nACGTACGTACGTACGTACGT\n";
  const result = await executeTool("workflow.16s-handoff", {
    fasta_text: fasta,
    filename: "query-16s.fasta"
  }, { env: {} });
  assert.equal(result.ok, true);
  assert.equal(result.execution_location, "prepared handoff");
  assert.equal(result.handoff.page, "16s.html");
  assert.equal(result.handoff.payload.fasta_text, fasta);
  assert.match(result.result_card.summary, /No sequence has been sent/);
  assert.match(result.result_card.summary, /Send FASTA to NCBI & run BLASTN/);
  assert.equal(result.result_card.execution_location, "prepared handoff");
  assert.equal(result.output.valid_records, 1);
  assert.equal(Object.hasOwn(result, "rid"), false);
  assert.equal(Object.hasOwn(result, "consent_token"), false);
  assert.match(result.evidence, /no job was submitted/);
});


test("16S FASTA handoff tells the researcher to use the direct, disclosed in-chat NCBI action", async () => {
  const result = await executeTool("workflow.16s-handoff", {
    fasta_text: ">sample_16s\nACGTACGTACGTACGTACGT\n"
  }, { env: {} });
  assert.equal(result.ok, true);
  assert.equal(result.handoff.page, "16s.html");
  assert.match(result.result_card.summary, /Send FASTA to NCBI & run BLASTN/);
  assert.match(result.result_card.summary, /No sequence has been sent/);
});


test("chat taxonomy parser uses private FASTA query lengths to calculate BLAST coverage", async () => {
  const tsv = [
    ["query_1", "AB123", "99.9", "900", "1", "0", "1", "900", "1", "900", "0", "2500"].join("\t")
  ].join("\n");
  const result = await executeTool("microbiome-16s.taxonomy", {
    tsv_text: tsv, schema: "standard", query_lengths: { query_1: 1000 }
  }, { env: {} });
  assert.equal(result.ok, true);
  assert.equal(result.output.ncbi_reported_best_hits[0].query_coverage_percent, 90);
  assert.equal(result.result_card.fields["Query coverage percent"][0], 90);
});

test("chat taxonomy parser rejects invalid query length sidecars", async () => {
  const result = await executeTool("microbiome-16s.taxonomy", {
    tsv_text: "x", schema: "auto", query_lengths: { query_1: 10001 }
  }, { env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "invalid_arguments");
  assert.match(result.error.message, /query_lengths contains an invalid/);
});


test("phylogenetics chat handoff offers the explicit Galaxy run action without submitting a job", async () => {
  const fasta = [
    ">taxon_a", "ACGTACGTACGTACGT",
    ">taxon_b", "ACGTACGTTCGTACGT",
    ">taxon_c", "ACGTTCGTACGTACGT"
  ].join("\n");
  const result = await executeTool("workflow.phylo-handoff", {
    fasta_text: fasta,
    filename: "chat-phylo.fasta"
  }, { env: {} });
  assert.equal(result.ok, true);
  assert.equal(result.execution_location, "prepared handoff");
  assert.equal(result.handoff.page, "phylo.html");
  assert.equal(result.handoff.records, 3);
  assert.match(result.handoff.destination, /Galaxy Europe MAFFT alignment and IQ-TREE/);
  assert.match(result.result_card.summary, /No sequence has been sent/);
  assert.match(result.result_card.summary, /Send FASTA to Galaxy & run MAFFT \+ IQ-TREE/);
  assert.match(result.result_card.summary, /phylogenetics page remains a fallback/);
  assert.match(result.evidence, /no job was submitted/);
  assert.equal(Object.hasOwn(result, "plan_id"), false);
  assert.equal(Object.hasOwn(result, "provider_job_id"), false);
});

test("phylogenetics chat handoff warns when fewer than three valid distinct sequences are supplied", async () => {
  const fasta = ">taxon_a\nACGTACGT\n>taxon_b\nACGTACGA\n";
  const result = await executeTool("workflow.phylo-handoff", {
    fasta_text: fasta
  }, { env: {} });
  assert.equal(result.ok, true);
  assert.equal(result.result_card.status, "prepared_with_warnings");
  assert.equal(result.handoff.records, 2);
  assert.match(result.result_card.summary, /at least 3 valid, distinct DNA sequences/);
  assert.match(result.result_card.summary, /phylogenetics page remains a fallback/);
});


test("phylogenetics handoff does not offer a Run action for duplicate sequence content", async () => {
  const fasta = [
    ">taxon_a", "ACGTACGTACGTACGT",
    ">taxon_b", "ACGTACGTACGTACGT",
    ">taxon_c", "ACGTACGTACGTACGT"
  ].join("\n");
  const result = await executeTool("workflow.phylo-handoff", {
    fasta_text: fasta
  }, { env: {} });
  assert.equal(result.ok, true);
  assert.equal(result.result_card.status, "prepared_with_warnings");
  assert.equal(result.result_card.counts.distinct_sequences, 1);
  assert.equal(result.handoff.records, 1);
  assert.match(result.result_card.summary, /3 valid record\(s\) and 1 distinct sequence\(s\)/);
});
