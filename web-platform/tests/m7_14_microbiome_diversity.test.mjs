// M7.14.2 LABELLED DIVERSITY / REPORT TESTS — fixture SHAPE only, ZERO live calls.
// Fixtures exercise the deterministic helpers; the production engine uses the
// same helpers on ACTUAL retrieved Galaxy artifacts. No significance, group
// separation or invented release is accepted here.
import test from "node:test";
import assert from "node:assert/strict";
import { diversityCountsNote } from "../public/js/diversity-note.js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  aggregateByRank, chooseRarefactionDepth, computeAlphaFromTable, computeBrayCurtis, rarefyTable,
  computePcoa, parseFeatureTable, parseRepSeqsFasta, parseTaxonomyTsv,
  validateFeatureTableIntegrity
} from "../functions/api/ai/workflows/microbiome/parsers.js";
import { buildExports, buildResult } from "../functions/api/ai/workflows/microbiome/engine.js";
import { QIIME_CLASSIFIER, classifierProvenance } from "../functions/api/ai/workflows/microbiome/classifier-prep.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(resolve(HERE, "fixtures/m7_14_microbiome", name), "utf8");

function parsed() {
  return {
    table: parseFeatureTable(fixture("feature-table.tsv")),
    repSeqs: parseRepSeqsFasta(fixture("rep-seqs.fasta")),
    taxonomy: parseTaxonomyTsv(fixture("taxonomy.tsv"))
  };
}

test("REAL TABLE / alpha, Bray–Curtis and PCoA derive from parsed feature-table counts", () => {
  const { table } = parsed();
  assert.equal(table.available, true);
  assert.deepEqual(table.totals, { sampleA: 12, sampleB: 13, sampleC: 9 });

  const alpha = computeAlphaFromTable(table);
  const sampleA = alpha.samples.find((entry) => entry.sample_id === "sampleA");
  assert.equal(sampleA.observed_features, 2);
  const expectedShannon = -((10 / 12) * Math.log(10 / 12) + (2 / 12) * Math.log(2 / 12));
  assert.equal(sampleA.shannon, Math.round(expectedShannon * 1_000_000) / 1_000_000);
  assert.equal(sampleA.faith_pd, null, "no rooted tree is required or invented");
  assert.match(alpha.basis, /worker_computed_from_real_feature_table_counts/);

  const beta = computeBrayCurtis(table);
  assert.equal(beta.metric, "bray_curtis");
  assert.equal(beta.samples.length, 3);
  assert.equal(beta.matrix[0][1], 0.44); // (5+5+1)/(12+13)
  assert.match(beta.basis, /worker_computed_from_real_feature_table_counts/);

  const pcoa = computePcoa(beta, { dimensions: 2 });
  assert.equal(pcoa.available, true);
  assert.equal(pcoa.coordinates.length, 3);
  assert.ok(pcoa.axes.length >= 1);
  assert.ok(Object.values(pcoa.variance_explained ?? {}).every((value) => value >= 0 && value <= 1));
  assert.match(pcoa.basis, /worker_computed_from_real_distance_matrix/);
});

test("RAREFACTION / depth and excluded samples come from real post-denoising counts", () => {
  const real = parsed().table;
  const withZeroSample = { ...real, sample_ids: [...real.sample_ids, "emptySample"],
    totals: { ...real.totals, emptySample: 0 } };
  const depth = chooseRarefactionDepth(withZeroSample, { metadata: { sample_ids: real.sample_ids } });
  assert.equal(depth.depth, 9); // smallest real non-zero per-sample total
  assert.match(depth.basis, /derived_from_retrieved_feature_table_post_denoising_counts/);
  assert.equal(depth.included.length, 3);
  assert.equal(depth.excluded.length, 1);
  assert.deepEqual(depth.excluded[0], { sample_id: "emptySample", post_denoising_reads: 0,
    reason: "zero_or_insufficient_assignable_reads_after_denoising" });
  const missing = chooseRarefactionDepth(null);
  assert.equal(missing.available, false);
  assert.equal(missing.depth, null);
});

test("UNCLASSIFIED / features without a taxon are retained in composition and exports", async () => {
  const { table, repSeqs, taxonomy } = parsed();
  assert.equal(taxonomy.by_feature.asv3.unclassified, true);
  const composition = aggregateByRank(table, taxonomy, { rank: "phylum" });
  assert.equal(composition.available, true);
  const sampleB = composition.samples.find((entry) => entry.sample_id === "sampleB");
  const unclassified = sampleB.taxa.find((entry) => entry.taxon === "Unclassified");
  assert.ok(unclassified, "unclassified reads must not be dropped");
  assert.equal(unclassified.count, 1);
  const integrity = validateFeatureTableIntegrity({ table, repSeqs, taxonomy,
    metadata: { sample_ids: table.sample_ids } });
  assert.equal(integrity.coverage.features_with_taxonomy, 3, "present assignments are counted, not invented");

  const state = { run_id: "job_aaaaaaaaaaaaaaaa", input: { source: {} }, discovery: { tools: {}, classifier: {} },
    steps: { dada2_denoise: { tool_version: "2026.1.0" }, taxonomy: { tool_version: "2026.1.0" } },
    results: { alpha: computeAlphaFromTable(table), beta: computeBrayCurtis(table),
      pcoa: computePcoa(computeBrayCurtis(table)) },
    _parsed: { table, repSeqs, taxonomy }, artifacts: [] };
  const exports = await buildExports(state, "fixture report");
  const taxonomyExport = exports.find((entry) => entry.name === "taxonomy.tsv");
  assert.match(taxonomyExport.content, /asv3\tUnassigned\t/);
  assert.equal(taxonomyExport.content.split("\n").length, 4, "header plus all three assignments");
  const tableExport = exports.find((entry) => entry.name === "feature-table.tsv");
  assert.match(tableExport.content, /asv1\t10\t5\t0/);
});

test("REPORT / classifier provenance, caveats, real diversity basis and no significance claim", async () => {
  const { table, repSeqs, taxonomy } = parsed();
  const prep = { ...classifierProvenance(), status: "uploaded", source: "verified_url_import_into_existing_history",
    computed_sha256: QIIME_CLASSIFIER.expected_sha256, dataset_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    history_id: "11111111111111111111111111111111", job_id: "url-job-0001" };
  const alpha = computeAlphaFromTable(table);
  const beta = computeBrayCurtis(table);
  const pcoa = computePcoa(beta);
  const state = {
    run_id: "job_aaaaaaaaaaaaaaaa", plan_id: "plan_aaaaaaaaaaaaaaaa", status: "succeeded",
    input: { sample_count: 3, sample_ids: table.sample_ids, source: {} },
    input_sha256: "a".repeat(64), metadata_sha256: "b".repeat(64),
    params: { trim_left: 0, trunc_len: 120, rarefaction_depth: 9 },
    discovery: { tools: {}, classifier: { available: true, option_label: QIIME_CLASSIFIER.identity } },
    classifier_prep: prep,
    results: { qc: { available: false, reason: "no tool qc" }, asv: { available: true },
      taxonomy, composition: aggregateByRank(table, taxonomy), alpha, beta, pcoa,
      ordination: { available: true }, rarefaction: chooseRarefactionDepth(table) },
    _parsed: { table, repSeqs, taxonomy }, artifacts: [], errors: [], steps: {},
    validation: { status: "pass" }, execution_mode: "real"
  };
  const result = await buildResult(state);
  for (const fragment of [QIIME_CLASSIFIER.url, QIIME_CLASSIFIER.expected_sha256,
    QIIME_CLASSIFIER.expected_bytes, prep.identity, "sklearn 1.4.2", "2024.5–2026.1",
    prep.dataset_id, prep.history_id, prep.job_id]) {
    assert.ok(result.report.includes(String(fragment)), `report is missing ${fragment}`);
  }
  assert.match(result.report, /Rarefaction depth: 9/);
  assert.match(result.report, /unrarefied feature-table counts/i);
  assert.match(result.report, /rarefaction depth was not applied/i);
  assert.match(result.report, /natural logarithm \(ln\)/i);
  assert.equal(result.limitations.filter((line) => /unrarefied/.test(line)).length, 1);
  assert.equal(result.rarefaction.depth, 9);
  assert.equal(result.diversity_basis.alpha, alpha.basis);
  assert.equal(result.diversity_basis.beta, beta.basis);
  assert.equal(result.diversity_basis.pcoa, pcoa.basis);
  assert.ok(result.limitations.some((item) => /F515–R806/.test(item) && /full-length/.test(item)));
  assert.ok(result.limitations.some((item) => /Species-level SILVA/.test(item)));
  assert.ok(result.limitations.some((item) => /No statistical significance/.test(item)));
  assert.doesNotMatch(JSON.stringify(result), /SILVA 144|silva-144/i);
  // Visualizations/downloads read the stored result, not a fixture value:
  const alphaExport = result.exports.find((entry) => entry.name === "alpha-diversity.tsv");
  assert.match(alphaExport.content, /sampleA\t2\t/);
  assert.doesNotMatch(alphaExport.content, /sampleA\t3\t1\.02/, "fixture alpha must not be reused as a result");
});

test("REPORT / the unrarefied-counts note names what each value was computed from", () => {
  const computed = "worker_computed_from_real_feature_table_counts";
  assert.match(diversityCountsNote("parsed_from_tool_output", "parsed_from_tool_output"), /Galaxy's own job on the unrarefied/);
  assert.equal(diversityCountsNote(undefined, null), null);
  const beta = diversityCountsNote("parsed_from_tool_output", computed);
  assert.match(beta, /^Bray–Curtis distances use unrarefied/);
  assert.match(beta, /Shannon\) come from Galaxy/);
  assert.doesNotMatch(beta, /natural logarithm/, "Galaxy's logarithm base is not ours to state");
  assert.match(diversityCountsNote(computed, computed), /Shannon\) and Bray–Curtis distances use unrarefied/);
});

const wide = (order) => {
  const totals = { deep: 5000, shallow: 50, empty: 0 };
  const feature_ids = order.map((n) => `f${n}`);
  const counts = Object.fromEntries(order.map((n) => [`f${n}`, { deep: 50, shallow: n < 50 ? 1 : 0, empty: 0 }]));
  return { available: true, sample_ids: ["deep", "shallow", "empty"], feature_ids, counts, totals };
};
const upTo = (n) => Array.from({ length: n }, (_, i) => i);

test("RAREFY / every included sample ends at the chosen depth, drawn only from its own reads", () => {
  const table = wide(upTo(100));
  const before = JSON.stringify(table);
  const choice = chooseRarefactionDepth(table);
  const rarefied = rarefyTable(table, choice);
  assert.equal(rarefied.depth, 50);
  assert.deepEqual(rarefied.sample_ids, ["deep", "shallow"], "the empty sample is left out");
  for (const sample of rarefied.sample_ids) {
    const kept = rarefied.feature_ids.map((id) => rarefied.counts[id][sample] ?? 0);
    assert.equal(kept.reduce((a, b) => a + b, 0), 50);
    rarefied.feature_ids.forEach((id, i) => assert.ok(kept[i] <= table.counts[id][sample]));
  }
  assert.deepEqual(upTo(100).map((n) => rarefied.counts[`f${n}`].shallow ?? 0), upTo(100).map((n) => (n < 50 ? 1 : 0)),
    "a sample already at the depth is unchanged");
  assert.equal(JSON.stringify(table), before, "the source table is not modified");
  assert.deepEqual([rarefied.reads_kept, rarefied.reads_total], [100, 5050]);
  assert.match(computeBrayCurtis(rarefied).basis, /rarefied_feature_table_counts/);
});

test("RAREFY / repeatable, independent of row order, and statistically unbiased", () => {
  const choice = chooseRarefactionDepth(wide(upTo(100)));
  const a = computeAlphaFromTable(rarefyTable(wide(upTo(100)), choice));
  const b = computeAlphaFromTable(rarefyTable(wide(upTo(100).reverse()), choice));
  const observed = (alpha) => alpha.samples.map((s) => s.observed_features);
  assert.deepEqual(observed(a), observed(b));
  assert.deepEqual(a, computeAlphaFromTable(rarefyTable(wide(upTo(100)), choice)));

  // 30 % of reads are feature x: the mean over many seeds must match.
  const table = { available: true, sample_ids: ["s"], feature_ids: ["x", "y"], counts: { x: { s: 300 }, y: { s: 700 } }, totals: { s: 1000 } };
  const draws = upTo(2000).map((seed) => rarefyTable(table, { depth: 100, included: [{ sample_id: "s" }] }, { seed }).counts.x.s ?? 0);
  const mean = draws.reduce((x, y) => x + y, 0) / draws.length;
  const variance = draws.reduce((x, y) => x + (y - mean) ** 2, 0) / draws.length;
  assert.ok(Math.abs(mean - 30) < 0.5, `mean ${mean}`);
  assert.ok(Math.abs(variance - 18.92) < 2.5, `hypergeometric variance, got ${variance}`);
});

test("RAREFY / impossible cases are refused, not approximated", () => {
  const table = { available: true, sample_ids: ["s"], feature_ids: ["x"], counts: { x: { s: 5.5 } }, totals: { s: 5.5 } };
  assert.match(rarefyTable(table, { depth: 5, included: [{ sample_id: "s" }] }).reason, /whole-number/);
  assert.equal(rarefyTable(null, { depth: 5 }).available, false);
  assert.equal(rarefyTable(wide([1]), { depth: null, included: [] }).available, false);
});

test("REPORT / rarefied values are described as rarefied, with depth, seed and reads kept", () => {
  const basis = "worker_computed_from_rarefied_feature_table_counts";
  const note = diversityCountsNote(basis, basis, { depth: 748, excluded: [], applied: { seed: 7, reads_kept: 25432, reads_total: 134820 } });
  assert.match(note, /rarefied to 748 reads per sample, keeping 25,432 of 134,820 reads/);
  assert.match(note, /fixed seed 7/);
  assert.doesNotMatch(note, /unrarefied|not applied/);
});
