// M7.9 parity: the Worker executor must return the exact same scientific
// objects as the already-shipped browser functions. No calculation is changed
// or re-derived. D5 model-facing minimization removes raw `sequence` from
// `validation.records[]` (and caps sizes) for MODEL output only; the pure
// validator functions (validateFasta / calculateStatistics) and human/local
// API behavior are unchanged, and `statistics` is still deepEqual.
import test from "node:test";
import assert from "node:assert/strict";

import { executeTool, getAssistantToolDefinitions } from "../functions/api/assistant/tools.js";
import { validateFasta } from "../public/js/fasta.js";
import { calculateStatistics } from "../public/js/statistics.js";

const FASTA = ">test_sequence\nACGTACGTACGT";
const PROJECT_DATASET = "ds_0123456789abcdef";

function args(sequenceType, fastaText = FASTA) {
  return {
    sequence_type: sequenceType,
    dataset_id: PROJECT_DATASET,
    filename: "test.fasta",
    fasta_text: fastaText
  };
}

test("sequence-stats.validate matches validateFasta (science preserved; raw sequence minimized for model)", async () => {
  const expected = validateFasta(FASTA, "dna");
  const result = await executeTool("sequence-stats.validate", args("dna"));
  assert.equal(result.ok, true);
  // Scientific report fields are preserved verbatim.
  assert.equal(result.output.validation.total_records, expected.total_records);
  assert.equal(result.output.validation.valid_records, expected.valid_records);
  assert.equal(result.output.validation.invalid_records, expected.invalid_records);
  assert.equal(result.output.validation.file_valid, expected.file_valid);
  assert.deepEqual(result.output.validation.file_errors, expected.file_errors);
  assert.equal(result.output.validation.records.length, expected.records.length);
  // D5: model-facing records carry bounded scalars only; raw `sequence` removed.
  assert.deepEqual(Object.keys(result.output.validation.records[0]).sort(),
    ["ambiguous", "errors", "id", "length", "valid", "warnings"].sort());
  assert.equal(result.output.validation.records[0].id, expected.records[0].id);
  assert.equal(result.output.validation.records[0].length, expected.records[0].length);
  assert.equal(result.output.validation.records[0].valid, expected.records[0].valid);
  assert.equal(Object.hasOwn(result.output.validation.records[0], "sequence"), false);
  assert.equal(JSON.stringify(result.output.validation).includes("ACGTACGTACGT"), false);
  // Pure validator output is untouched for local/human callers.
  assert.ok(Object.hasOwn(expected.records[0], "sequence"));
  assert.equal(result.execution_location, "worker");
  assert.equal(result.backend_declared, "local-python");
  assert.equal(result.evidence, "actual tool output");
  assert.ok(result.source.includes("public/js/fasta.js"));
});

test("sequence-stats.profile matches validateFasta + calculateStatistics exactly", async () => {
  const validation = validateFasta(FASTA, "dna");
  const statistics = calculateStatistics(validation);
  const result = await executeTool("sequence-stats.profile", args("dna"));

  assert.equal(result.ok, true);
  // statistics computed from full genuine validation; returned verbatim.
  assert.deepEqual(result.output.statistics, statistics);
  // model-facing `validation.records[]` is minimized but scientific fields kept.
  assert.equal(result.output.validation.total_records, validation.total_records);
  assert.equal(result.output.validation.valid_records, validation.valid_records);
  assert.equal(Object.hasOwn(result.output.validation.records[0], "sequence"), false);
  assert.equal(result.output.statistics.summary.total_length, 12);
  assert.equal(result.output.statistics.summary.n50, 12);
  assert.equal(result.output.statistics.records[0].gc_percent, 50);
  assert.deepEqual(result.output.statistics.summary.nucleotide_counts, { A: 3, T: 3, G: 3, C: 3 });
  assert.equal(result.result_card.statistics.gc_percent_mean, 50);
  assert.equal(result.result_card.evidence, "actual tool output");
  assert.equal(Object.hasOwn(result.result_card.records[0] ?? {}, "sequence"), false);
});

test("protein profile uses the same pure functions and reports no GC value", async () => {
  const protein = ">test_protein\nACDEFGHIKLMNPQRSTVWY";
  const validation = validateFasta(protein, "protein");
  const statistics = calculateStatistics(validation);
  const result = await executeTool("sequence-stats.profile", args("protein", protein));
  assert.equal(result.ok, true);
  assert.deepEqual(result.output.statistics, statistics);
  assert.equal(Object.hasOwn(result.output.validation.records[0], "sequence"), false);
  assert.equal(result.output.statistics.records[0].gc_percent, null);
});

test("invalid FASTA is a real tool result with the same validation report", async () => {
  const bad = ">bad\nACGTZ";
  const validation = validateFasta(bad, "dna");
  const result = await executeTool("sequence-stats.validate", args("dna", bad));
  assert.equal(result.ok, true);
  assert.equal(result.output.validation.file_valid, validation.file_valid);
  assert.equal(result.output.validation.file_valid, false);
  assert.equal(result.output.validation.records[0].valid, validation.records[0].valid);
  assert.deepEqual(result.output.validation.records[0].errors, validation.records[0].errors);
  assert.equal(Object.hasOwn(result.output.validation.records[0], "sequence"), false);
  assert.equal(result.result_card.status, "invalid");
});

test("a tool implementation failure is reported, never replaced with fake output", async () => {
  const result = await executeTool("sequence-stats.validate", args("dna"), {
    validateFasta() { throw new Error("injected failure"); }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "tool_execution_failed");
  assert.equal(result.error.message, "injected failure");
  assert.equal(Object.hasOwn(result, "output"), false);
  assert.equal(Object.hasOwn(result, "result_card"), false);
});

test("tool definitions come only from the registry and stay within the allowlist", () => {
  const definitions = getAssistantToolDefinitions();
  assert.deepEqual(definitions.map((item) => item.function.name), [
  "sequence-stats.validate", "sequence-stats.profile",
  "microbiome-16s.blast-parse", "microbiome-16s.taxonomy", "phylogenetics.validate",
  "protein.validate", "protein.annotate", "protein.get_result", "protein.get_domain_details",
  "microbiome.validate", "microbiome.annotate", "microbiome.run", "microbiome.get_result",
  "workflow.16s-handoff", "workflow.phylo-handoff", "workflow.microbiome-handoff", "workflow.protein-handoff",
  "site.open_tool",
  "literature.search", "literature.get", "protein.uniprot", "protein.interpro", "structure.alphafold",
  "structure.pdb", "pathway.reactome", "gene.ensembl", "variant.ensembl", "target.open_targets", "drug.open_targets", "ncbi.entrez",
  "alignment.mafft", "alignment.mafft_status", "alignment.mafft_result", "web.search", "web.read"
]);
  // The strict wire-shape assertions stay on the two long-standing tools; the
  // four M7.13 protein manifests are asserted in m7_13_protein_tool.test.mjs.
  for (const definition of definitions.filter((item) => item.function.name.startsWith("sequence-stats."))) {
    // In chat, inline FASTA is a transient Worker calculation and does not
    // require a workspace dataset identifier. The manifest's optional
    // dataset_id property remains declared for compatibility.
    assert.deepEqual(definition.function.parameters.required, [
      "sequence_type", "fasta_text", "filename"
    ]);
    assert.equal(definition.function.parameters.properties.dataset_id.type, "string");
    assert.equal(definition.function.parameters.additionalProperties, false);
    assert.equal(definition.function.parameters.properties.fasta_text.maxLength, 65536);
  }
});
