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
