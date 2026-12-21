import test from "node:test";
import assert from "node:assert/strict";
import {
  preparePrivateToolInput,
  redactBiologicalPayloads,
  summarizePrivateToolResult
} from "../functions/api/assistant/_private-input.js";

test("redacts complete FASTA blocks and preserves the researcher instruction", () => {
  const input = "Profile this DNA FASTA and report its real statistics:\n>private_sample_01\nACGTACGTACGT";
  const prepared = preparePrivateToolInput(input, "sequence-stats.profile");
  assert.equal(prepared.hasPayload, true);
  assert.equal(prepared.toolRequest.name, "sequence-stats.profile");
  assert.equal(prepared.toolRequest.args.fasta_text, ">private_sample_01\nACGTACGTACGT");
  assert.match(prepared.message, /Profile this DNA FASTA/);
  assert.match(prepared.message, /payload withheld from 9Router/);
  assert.doesNotMatch(prepared.message, /private_sample_01|ACGTACGTACGT/);
});

test("redacts labelled FASTQ, barcode and metadata sections", () => {
  const input = [
    "Validate this 16S input:",
    "Reads:",
    "@private_sample",
    "ACGT",
    "+",
    "!!!!",
    "Barcodes:",
    "#SampleID\tBarcodeSequence",
    "private_sample\tAAAA",
    "Metadata:",
    "#SampleID\tGroup",
    "private_sample\tcase"
  ].join("\n");
  const prepared = preparePrivateToolInput(input, "microbiome.validate");
  assert.equal(prepared.hasPayload, true);
  assert.equal(prepared.toolRequest.name, "microbiome.validate");
  assert.equal(prepared.toolRequest.args.reads_text, "@private_sample\nACGT\n+\n!!!!");
  assert.equal(prepared.toolRequest.args.barcodes_text, "#SampleID\tBarcodeSequence\nprivate_sample\tAAAA");
  assert.equal(prepared.toolRequest.args.metadata_text, "#SampleID\tGroup\nprivate_sample\tcase");
  assert.doesNotMatch(prepared.message, /private_sample|ACGT|AAAA|case/);
  assert.match(prepared.message, /Reads: \[biological input withheld/);
  assert.match(prepared.message, /Barcodes: \[biological input withheld/);
  assert.match(prepared.message, /Metadata: \[biological input withheld/);
});

test("redacts sequence-like lines even when not provided as FASTA", () => {
  const raw = "Please inspect this sequence:\nACGTACGTACGTACGT";
  const redacted = redactBiologicalPayloads(raw);
  assert.doesNotMatch(redacted, /ACGTACGTACGTACGT/);
  assert.match(redacted, /withheld from 9Router/);
});

test("private tool summaries retain only bounded measurements, never identifiers or raw inputs", () => {
  const result = {
    ok: true,
    tool_id: "sequence-stats.profile",
    result_card: {
      status: "valid",
      summary: "private_sample ACGTACGTACGT private-digest",
      counts: { total_records: 1, valid_records: 1, invalid_records: 0 },
      statistics: { total_length: 12, gc_percent_mean: 50 },
      records: [{ id: "private_sample", sequence: "ACGTACGTACGT", md5: "private-digest" }]
    },
    output: { validation: { records: [{ id: "private_sample", md5: "private-digest" }] } }
  };
  const summary = summarizePrivateToolResult("sequence-stats.profile", result);
  const wire = JSON.stringify(summary);
  assert.equal(summary.ok, true);
  assert.equal(summary.statistics.total_length, 12);
  assert.equal(summary.counts.valid_records, 1);
  assert.doesNotMatch(wire, /private_sample|ACGTACGTACGT|private-digest|md5|checksum|fasta_text/);
});

test("protein summaries exclude accession, sequence, FASTA and digest", () => {
  const summary = summarizePrivateToolResult("protein.validate", {
    ok: true,
    tool_id: "protein.validate",
    result_card: { status: "ok", summary: "1 protein record validated." },
    output: {
      validation: {
        valid: true,
        mode: "fasta",
        records: [{ id: "P_PRIVATE", length: 20, md5: "private-digest", sequence: "MEEPQSDPSVEPPLSQETFSD" }],
        errors: []
      }
    }
  });
  const wire = JSON.stringify(summary);
  assert.equal(summary.validation.valid, true);
  assert.equal(summary.validation.record_lengths[0].length, 20);
  assert.doesNotMatch(wire, /P_PRIVATE|private-digest|MEEPQSDPSVEPPLSQETFSD|md5/);
});

test("short explicitly labelled sequences and unlabelled FASTQ records are redacted", () => {
  const labelled = redactBiologicalPayloads("Validate this input:\nSequence: ACGT");
  assert.doesNotMatch(labelled, /Sequence: ACGT/);
  assert.match(labelled, /withheld from 9Router/);

  const fastq = [
    "Please inspect this read:",
    "@private_read_01",
    "ACGTACGT",
    "+",
    "!!!!!!!!"
  ].join("\n");
  const redactedFastq = redactBiologicalPayloads(fastq);
  assert.doesNotMatch(redactedFastq, /private_read_01|ACGTACGT|!!!!!!!!/);
  assert.match(redactedFastq, /withheld from 9Router/);
});

test("unsupported or approval-gated private inputs are redacted without an executable tool request", () => {
  const input = "Submit an InterProScan job for this protein:\n>P_PRIVATE\nMEEPQSDPSVEPPLSQETFSD";
  const prepared = preparePrivateToolInput(input, null);
  assert.equal(prepared.hasPayload, true);
  assert.equal(prepared.toolRequest, null);
  assert.doesNotMatch(prepared.message, /P_PRIVATE|MEEPQSDPSVEPPLSQETFSD/);
});

test("redacts short unlabelled nucleotide lines when sequence intent is explicit", () => {
  const input = "Please inspect this DNA sequence:\nACGT\nGGTA";
  const redacted = redactBiologicalPayloads(input);
  assert.doesNotMatch(redacted, /ACGT|GGTA/);
  assert.match(redacted, /withheld from 9Router/);
});

test("redacts independent unlabelled sequences when labelled input sections are also present", () => {
  const mixed = [
    "Please inspect this additional sequence:",
    "ACGTACGTACGTACGT",
    "Reads:",
    "@sample_read",
    "ACGT",
    "+",
    "!!!!",
    "Metadata:",
    "#SampleID\tGroup",
    "sample_read\tcase"
  ].join("\n");
  const redacted = redactBiologicalPayloads(mixed);
  assert.doesNotMatch(redacted, /ACGTACGTACGTACGT|sample_read|!!!!|case/);
  assert.match(redacted, /withheld from 9Router/);
});


test("protein FASTA is privately prepared for a page-owned annotation handoff", () => {
  const fasta = ">p53\nMEEPQSDPSVEPPLSQETFSDLWKLLPEN";
  const prepared = preparePrivateToolInput(
    ["Annotate this protein FASTA with UniProt and InterPro:", fasta].join(String.fromCharCode(10)),
    "workflow.protein-handoff"
  );
  assert.equal(prepared.hasPayload, true);
  assert.equal(prepared.toolRequest.name, "workflow.protein-handoff");
  assert.equal(prepared.toolRequest.args.fasta_text, fasta);
  assert.match(prepared.message, /protein FASTA/i);
  assert.match(prepared.message, /payload withheld from 9Router/);
  assert.doesNotMatch(prepared.message, /p53|MEEPQSDPSVEPPLSQETFSDLWKLLPEN/);
});


test("BLAST TSV result blocks are withheld from the model and routed to the Worker taxonomy tool", () => {
  const tsv = [
    "qseqid\tsacc\tstaxids\tsscinames\tpident\tlength\tqstart\tqend\tqlen\tevalue\tbitscore\tqcovs",
    "query_1\tAB123\t1234\tTest species\t99.5\t1400\t1\t1400\t1400\t0\t2500\t100"
  ].join("\n");
  const prepared = preparePrivateToolInput(
    "Parse the real NCBI BLAST TSV and derive conservative 16S taxonomy.\ntsv:\n" + tsv,
    "microbiome-16s.taxonomy"
  );
  assert.equal(prepared.hasPayload, true);
  assert.equal(prepared.toolRequest.name, "microbiome-16s.taxonomy");
  assert.equal(prepared.toolRequest.args.tsv_text, tsv);
  assert.equal(prepared.toolRequest.args.schema, "auto");
  assert.match(prepared.message, /Parse the real NCBI BLAST TSV/);
  assert.match(prepared.message, /BLAST TSV: \[biological input withheld/);
  assert.doesNotMatch(prepared.message, /AB123|Test species|99\.5|2500/);
});


test("private taxonomy summary preserves bounded NCBI-reported best hits without raw TSV or arbitrary fields", () => {
  const summary = summarizePrivateToolResult("microbiome-16s.taxonomy", {
    ok: true,
    tool_id: "microbiome-16s.taxonomy",
    result_card: { status: "valid", summary: "Taxonomy verdicts derived." },
    output: {
      summary: { total_queries: 1, queries_with_hits: 1 },
      verdict_counts: { insufficient_evidence: 1 },
      taxonomy_mapping: {
        loaded: false,
        note: "No taxonomy lineage map is loaded in public chat."
      },
      ncbi_reported_best_hits: [{
        query: "query_1",
        accession: "AB123",
        ncbi_taxids: "1234",
        ncbi_scientific_names: "Test species",
        identity_percent: 99.9,
        query_coverage_percent: 100,
        evalue: 0,
        bitscore: 2500,
        raw_tsv: "PRIVATE_RAW_TSV"
      }],
      raw_tsv: "PRIVATE_RAW_TSV"
    }
  });
  assert.equal(summary.taxonomy_mapping.loaded, false);
  assert.equal(summary.ncbi_reported_best_hits[0].accession, "AB123");
  assert.equal(summary.ncbi_reported_best_hits[0].ncbi_scientific_names, "Test species");
  assert.equal(summary.ncbi_reported_best_hits[0].identity_percent, 99.9);
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_RAW_TSV|raw_tsv/);
});


test("query-length sidecars are kept on the Worker while NCBI TSV remains privately routed", () => {
  const tsv = [
    ["qseqid", "sseqid", "pident", "length", "mismatch", "gapopen", "qstart", "qend", "sstart", "send", "evalue", "bitscore"].join("\t"),
    ["query_1", "AB123", "99.9", "900", "1", "0", "1", "900", "1", "900", "0", "2500"].join("\t")
  ].join("\n");
  const prepared = preparePrivateToolInput(
    "Analyze this NCBI BLAST result.\nquery_lengths:\n" + JSON.stringify({ query_1: 1000 }) + "\n\ntsv:\n" + tsv,
    "microbiome-16s.taxonomy"
  );
  assert.equal(prepared.toolRequest.args.query_lengths.query_1, 1000);
  assert.equal(prepared.toolRequest.args.tsv_text, tsv);
  assert.match(prepared.message, /Query lengths: \[biological input withheld/);
  assert.match(prepared.message, /BLAST TSV: \[biological input withheld/);
  assert.doesNotMatch(prepared.message, /query_1|AB123|2500/);
});
