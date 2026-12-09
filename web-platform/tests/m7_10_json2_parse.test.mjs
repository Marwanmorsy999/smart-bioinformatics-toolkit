// M7.10 FIXTURE tests for the offline BLAST JSON2 parser and result params.
// No live NCBI call, no provider mock, no 9Router call: these fixtures were
// hand-written for this test file and are labelled FIXTURE in their source.
import test from "node:test";
import assert from "node:assert/strict";

import { buildResultsParams } from "../functions/api/blast/_lib.js";
import { isJson2Report, parseBlastJson2, toDerivedTabular } from "../functions/api/blast/json2.js";
import {
  JSON2_FIXTURE_TEXT,
  JSON2_INVALID_JSON_FIXTURE_TEXT,
  JSON2_MALFORMED_FIXTURE_TEXT,
  JSON2_NO_HITS_FIXTURE_TEXT,
  NCBI_JSON2_FIXTURE_TEXT
} from "./fixtures/m7_10_json2_fixture.mjs";

const ENV = { NCBI_TOOL: "fixture-tests", NCBI_EMAIL: "fixture@example.invalid" };

test("OFFICIAL PARAMS: default results params are unchanged; json2 uses FORMAT_TYPE=JSON2 without ALIGNMENT_VIEW", () => {
  const tabular = buildResultsParams("RID123", ENV);
  assert.equal(tabular.get("CMD"), "Get");
  assert.equal(tabular.get("RID"), "RID123");
  assert.equal(tabular.get("FORMAT_TYPE"), "Text");
  assert.equal(tabular.get("ALIGNMENT_VIEW"), "Tabular");

  const structured = buildResultsParams("RID123", ENV, { format: "json2" });
  assert.equal(structured.get("CMD"), "Get");
  assert.equal(structured.get("RID"), "RID123");
  assert.equal(structured.get("FORMAT_TYPE"), "JSON2");
  assert.equal(structured.get("ALIGNMENT_VIEW"), null);
  assert.equal(structured.toString().includes("rRNA_typestrains%2F16S_ribosomal_RNA"), false);
});

test("FIXTURE: JSON2 parse keeps real query evidence and multi-hit descriptions", () => {
  const parsed = parseBlastJson2(JSON2_FIXTURE_TEXT);
  assert.equal(parsed.query.id, "fixture_query_1 16S isolate");
  assert.equal(parsed.query.length, 40);
  assert.equal(parsed.hits.length, 3);
  assert.equal(parsed.no_hits, false);

  const [first, second, third] = parsed.hits;
  assert.equal(first.rank, 1);
  assert.equal(first.accession, "NR_074666.1");
  assert.equal(first.organism, "Francisella tularensis");
  assert.equal(first.taxid, "1234");
  assert.equal(first.length, 1500);
  assert.equal(first.identity, 97.5);
  assert.equal(first.bitscore, 200);
  assert.equal(first.evalue, 1e-50);
  assert.equal(first.query_coverage, 100);
  assert.equal(second.accession, "WP_000002.1");
  assert.equal(second.taxid, null, "missing taxid stays null, never invented");
  assert.equal(second.organism, null);
  assert.equal(second.length, null);
  assert.equal(third.taxid, "1423", "array-valued taxid uses its first raw value");
});

test("FIXTURE: multi-HSP parse, reverse strand, coordinates and raw alignment strings", () => {
  const parsed = parseBlastJson2(JSON2_FIXTURE_TEXT);
  const hsps = parsed.hits[0].hsps;
  assert.equal(hsps.length, 2);
  assert.deepEqual(
    [hsps[0].hsp, hsps[0].qstart, hsps[0].qend, hsps[0].sstart, hsps[0].send, hsps[0].strand],
    [1, 1, 40, 1, 40, "plus"]
  );
  assert.deepEqual(
    [hsps[1].hsp, hsps[1].qstart, hsps[1].qend, hsps[1].sstart, hsps[1].send, hsps[1].strand],
    [2, 5, 30, 40, 15, "minus"]
  );
  assert.equal(hsps[0].qseq.length, 40);
  assert.equal(hsps[0].midline.length, 40);
  assert.equal(hsps[0].qseq, "ACGT".repeat(10));
  assert.equal(hsps[1].sseq.length, 26, "reverse-strand subject sequence kept verbatim");
  assert.equal(/^[ACGT]+$/.test(hsps[1].sseq), true);
  assert.equal(hsps[0].nident, 39);
  assert.equal(hsps[0].slen, 1500);
});

test("FIXTURE: coverage is computed from coordinates and qcovs is only a cross-check warning", () => {
  const parsed = parseBlastJson2(JSON2_FIXTURE_TEXT);
  const [plus, reverse] = parsed.hits[0].hsps;
  assert.equal(plus.query_coverage, 100); // (40-1+1)/40
  assert.equal(reverse.query_coverage, 65); // (30-5+1)/40
  assert.equal(parsed.hits[1].query_coverage, 50); // (20-1+1)/40
  assert.equal(parsed.hits[2].query_coverage, 27.5); // (20-10+1)/40
  assert.equal(parsed.hits[0].query_coverage, 100, "hit coverage is the union of real HSP query intervals");
  assert.equal(
    parsed.warnings.some((warning) => /qcovs \(70\).*coverage \(65\)/.test(warning)),
    true
  );
  assert.equal(
    parsed.warnings.some((warning) => /reverse strand/.test(warning)),
    true
  );
});

test("FIXTURE: coverage clamps to 0..100 and returns null without coordinates", () => {
  const build = (queryLen, overrides) => ({
    BlastOutput2: {
      report: {
        results: {
          search: {
            query_title: "coverage_fixture",
            query_len: queryLen,
            hits: [{ num: 1, description: [], hsps: [{ ...overrides }] }]
          }
        }
      }
    }
  });
  const clamped = parseBlastJson2(JSON.stringify(build(10, { qstart: 1, qend: 500 })));
  assert.equal(clamped.hits[0].query_coverage, 100);
  const partial = parseBlastJson2(JSON.stringify(build(8, { qstart: 2, qend: 3 })));
  assert.equal(partial.hits[0].query_coverage, 25);
  const missing = parseBlastJson2(JSON.stringify(build(0, { qstart: 1, qend: 8 })));
  assert.equal(missing.hits[0].query_coverage, null);
  assert.equal(missing.query.length, 0);
  assert.equal(missing.warnings.some((warning) => /coordinate-derived query coverage/.test(warning)), true);
});

test("FIXTURE: no-hit JSON2 is typed, not a synthesised hit", () => {
  const parsed = parseBlastJson2(JSON2_NO_HITS_FIXTURE_TEXT);
  assert.equal(parsed.no_hits, true);
  assert.equal(parsed.hits.length, 0);
  assert.equal(parsed.query.id, "fixture_no_hits");
  assert.equal(isJson2Report(parsed), true);
  assert.equal(toDerivedTabular(parsed).trim().split("\n").length, 2, "header + label only");
});

test("FIXTURE: malformed payloads yield warnings and empty results, never invented values", () => {
  for (const [label, raw, pattern] of [
    ["missing search", JSON2_MALFORMED_FIXTURE_TEXT, /report\.results\.search/],
    ["invalid json", JSON2_INVALID_JSON_FIXTURE_TEXT, /invalid JSON/],
    ["empty", "", /empty or non-text/],
    ["non-string", null, /empty or non-text/],
    ["wrong top level", "[]", /top level/]
  ]) {
    const parsed = parseBlastJson2(raw);
    assert.equal(parsed.hits.length, 0, label);
    assert.equal(parsed.no_hits, false, `${label}: cannot claim no hits`);
    assert.equal(isJson2Report(parsed), false, label);
    assert.equal(parsed.warnings.some((warning) => pattern.test(warning)), true, label);
  }
});

test("FIXTURE: derived tabular view is labelled, compatible, and uses only parsed fields", () => {
  const parsed = parseBlastJson2(JSON2_FIXTURE_TEXT);
  const tsv = toDerivedTabular(parsed);
  const lines = tsv.trim().split("\n");
  assert.match(lines[0], /^# derived_from: json2/);
  assert.equal(
    lines[1],
    "qseqid\tsacc\tstaxids\tsscinames\tpident\tlength\tqstart\tqend\tqlen\tevalue\tbitscore\tqcovs"
  );
  assert.equal(lines.length, 5, "label + header + three fixture data rows");
  assert.equal(lines[2].split("\t").length, 12);
  assert.match(lines[2], /^fixture_query_1 16S isolate\tNR_074666\.1\t1234\tFrancisella tularensis\t97\.5\t40\t1\t40\t40\t1e-50\t200\t100$/);
  assert.equal(tsv.includes("ACGTACGTACGTACGT"), false, "alignment strings are not duplicated into the summary");
});

test("FIXTURE: derived row uses the best-scoring HSP for numeric columns except qcovs (hit union)", () => {
  const payload = {
    BlastOutput2: {
      report: {
        results: {
          search: {
            query_title: "best_hsp_fixture",
            query_len: 40,
            hits: [{
              num: 1,
              description: [{ accession: "FIX001", organism: "Fixture organism", taxid: 7, length: 100 }],
              hsps: [
                { num: 1, bit_score: 50, identity: 80, evalue: "1e-5", length: 10, qstart: 1, qend: 10, sstart: 1, send: 10, qcovs: 25 },
                { num: 2, bit_score: 150, identity: 99, evalue: "1e-30", length: 40, qstart: 2, qend: 31, sstart: 1, send: 30, qcovs: 75 }
              ]
            }]
          }
        }
      }
    }
  };
  const parsed = parseBlastJson2(JSON.stringify(payload));
  const derived = toDerivedTabular(parsed);
  assert.match(derived, /best-scoring HSP/);
  const row = derived.trim().split("\n")[2].split("\t");
  // qseqid, sacc, staxids, sscinames, pident, length, qstart, qend, qlen, evalue, bitscore, qcovs
  // qcovs is the hit union [1,10] ∪ [2,31] = 31 bp of a 40 bp query = 77.5%.
  assert.deepEqual(row.slice(4), ["99", "40", "2", "31", "40", "1e-30", "150", "77.5"]);
  assert.equal(parsed.hits[0].identity, 99, "the same best HSP feeds the score summary");
  assert.equal(parsed.hits[0].bitscore, 150);
  assert.equal(parsed.hits[0].query_coverage, 77.5);
  assert.equal(parsed.hits[0].hsps[1].query_coverage, 75, "per-HSP span stays 30/40 = 75%");
});

test("FIXTURE: actual NCBI JSON2 aliases, scalar fields, derived percent identity and coverage", () => {
  const parsed = parseBlastJson2(NCBI_JSON2_FIXTURE_TEXT);
  const hit = parsed.hits[0];
  const hsp = hit.hsps[0];

  assert.equal(parsed.query.id, "HGSVZW3K014");
  assert.equal(parsed.query.length, 1450);
  assert.equal(hit.organism, "Francisella tularensis subsp. mediasiatica");
  assert.equal(hit.taxid, "135248");
  assert.equal(hit.length, 1524, "hit.len supplies hit length");
  assert.equal(hit.identity, 100);
  assert.equal(hit.bitscore, 2678.76);
  assert.equal(hit.evalue, 0);
  assert.equal(hit.query_coverage, 100, "query_from/query_to cover full query_len");

  assert.equal(hsp.qstart, 1);
  assert.equal(hsp.qend, 1450);
  assert.equal(hsp.sstart, 24);
  assert.equal(hsp.send, 1473);
  assert.equal(hsp.sseq, "A".repeat(1450), "hseq supplies subject sequence");
  assert.equal(hsp.strand, "plus");
  assert.equal(hsp.length, 1450, "align_len supplies HSP length");
  assert.equal(hsp.gaps, 0);
  assert.equal(hsp.gap, 0);
  assert.equal(hsp.midline, "|".repeat(1450));
  assert.equal(hsp.score, 1450);
  assert.equal(hsp.bit_score, 2678.76);
  assert.equal(hsp.evalue, 0);
  assert.equal(hsp.identity, 100, "identity/align_len*100 supplies percent identity");
  assert.equal(hsp.nident, 1450, "actual identity count supplies nident");
  assert.equal(hsp.query_coverage, 100);

  const row = toDerivedTabular(parsed).trim().split("\n")[2].split("\t");
  assert.deepEqual(row, [
    "HGSVZW3K014", "FIXTURE_NCBI_HIT", "135248", "Francisella tularensis subsp. mediasiatica",
    "100", "1450", "1", "1450", "1450", "0", "2678.76", "100"
  ]);
});

test("FIXTURE: actual NCBI fields are additive aliases; existing fields keep precedence", () => {
  const document = JSON.parse(NCBI_JSON2_FIXTURE_TEXT);
  const hit = document.BlastOutput2.report.results.search.hits[0];
  const hsp = hit.hsps[0];
  Object.assign(hsp, {
    qstart: 1, query_from: 2,
    qend: 1450, query_to: 3,
    sstart: 24, hit_from: 25,
    send: 1473, hit_to: 26,
    sseq: "C", hseq: "A",
    strand: "Minus", hit_strand: "Plus",
    length: 1450, align_len: 999,
    midline: "|", gap: 0, gaps: 2,
    nident: 1449
  });
  const parsedHsp = parseBlastJson2(JSON.stringify(document)).hits[0].hsps[0];
  assert.equal(parsedHsp.qstart, 1);
  assert.equal(parsedHsp.qend, 1450);
  assert.equal(parsedHsp.sstart, 24);
  assert.equal(parsedHsp.send, 1473);
  assert.equal(parsedHsp.sseq, "C");
  assert.equal(parsedHsp.strand, "minus");
  assert.equal(parsedHsp.length, 1450);
  assert.equal(parsedHsp.gap, 0);
  assert.equal(parsedHsp.nident, 1449);
});

test("FIXTURE: NCBI strand spellings normalize; coordinate derivation remains", () => {
  for (const [provider, expected] of [["Plus", "plus"], ["Minus", "minus"], ["plus", "plus"], ["minus", "minus"]]) {
    const document = JSON.parse(NCBI_JSON2_FIXTURE_TEXT);
    document.BlastOutput2.report.results.search.hits[0].hsps[0].hit_strand = provider;
    const hsp = parseBlastJson2(JSON.stringify(document)).hits[0].hsps[0];
    assert.equal(hsp.strand, expected);
  }

  const document = JSON.parse(NCBI_JSON2_FIXTURE_TEXT);
  const hsp = document.BlastOutput2.report.results.search.hits[0].hsps[0];
  delete hsp.hit_strand;
  delete hsp.query_strand;
  hsp.hit_from = 1473;
  hsp.hit_to = 24;
  assert.equal(parseBlastJson2(JSON.stringify(document)).hits[0].hsps[0].strand, "minus");
});

test("FIXTURE: percent identity derivation requires actual NCBI shape and no conflicting percent/nident/length", () => {
  function payloadWith(overrides = {}) {
    const document = JSON.parse(NCBI_JSON2_FIXTURE_TEXT);
    const hsp = document.BlastOutput2.report.results.search.hits[0].hsps[0];
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete hsp[key];
      else hsp[key] = value;
    }
    return JSON.stringify(document);
  }

  const partial = parseBlastJson2(payloadWith({ identity: 3, align_len: 4 })).hits[0].hsps[0];
  assert.equal(partial.identity, 75);
  assert.equal(partial.nident, 3);
  assert.equal(partial.length, 4);

  for (const conflict of [
    { identity_percent: 99 }, { pident: 99 }, { percent_identity: 99 }, { nident: 1449 }, { length: 1450 }
  ]) {
    const hsp = parseBlastJson2(payloadWith(conflict)).hits[0].hsps[0];
    if ("identity_percent" in conflict) assert.equal(hsp.identity, 99);
    else if ("pident" in conflict) assert.equal(hsp.identity, 99);
    else if ("percent_identity" in conflict) assert.equal(hsp.identity, 99);
    else if ("nident" in conflict) assert.equal(hsp.identity, 1450, "existing nident conflict prevents remapping");
    else assert.equal(hsp.identity, 1450, "existing length conflict prevents actual-NCBI inference");
  }

  const legacy = parseBlastJson2(payloadWith({ align_len: undefined })).hits[0].hsps[0];
  assert.equal(legacy.identity, 1450, "no align_len means no inference");
});

test("FIXTURE: malformed explicit percentage is not a conflict; valid explicit percentage wins", () => {
  function actualIdentityPayload() {
    return {
      BlastOutput2: {
        report: {
          results: {
            search: {
              query_id: "ncbi_shape",
              query_title: "ncbi_shape",
              query_len: 4,
              hits: [{
                num: 1,
                len: 4,
                description: [{ id: "FIX001", accession: "FIX001", title: "fixture", sciname: "Fixture", taxid: 1 }],
                hsps: [{
                  num: 1,
                  score: 4,
                  bit_score: 4,
                  evalue: 0,
                  identity: 3,
                  positive: 3,
                  gaps: 0,
                  query_from: 1,
                  query_to: 4,
                  hit_from: 1,
                  hit_to: 4,
                  query_strand: "Plus",
                  hit_strand: "Plus",
                  hseq: "ACGT",
                  midline: "||||",
                  align_len: 4
                }]
              }]
            }
          }
        }
      }
    };
  }

  function parsedWith(field, value) {
    const document = actualIdentityPayload();
    if (field !== null) document.BlastOutput2.report.results.search.hits[0].hsps[0][field] = value;
    return parseBlastJson2(JSON.stringify(document));
  }

  function derivedPident(parsed) {
    return toDerivedTabular(parsed).trim().split("\n")[2].split("\t")[4];
  }

  const noExplicit = parsedWith(null);
  assert.equal(noExplicit.hits[0].hsps[0].identity, 75);
  assert.equal(noExplicit.hits[0].identity, 75);
  assert.equal(noExplicit.hits[0].hsps[0].nident, 3);
  assert.equal(derivedPident(noExplicit), "75");

  for (const [field, value] of [
    ["pident", ""], ["pident", "bad"],
    ["identity_percent", "bad"], ["percent_identity", "bad"],
    ["identity_percent", ""], ["percent_identity", ""]
  ]) {
    const parsed = parsedWith(field, value);
    assert.equal(parsed.hits[0].hsps[0].identity, 75, `${field}=${JSON.stringify(value)}`);
    assert.equal(parsed.hits[0].identity, 75, `${field}: hit identity`);
    assert.equal(parsed.hits[0].hsps[0].nident, 3, `${field}: nident`);
    assert.equal(derivedPident(parsed), "75", `${field}: derived pident`);
  }

  for (const field of ["pident", "identity_percent", "percent_identity"]) {
    const parsed = parsedWith(field, 99);
    assert.equal(parsed.hits[0].hsps[0].identity, 99, `${field}: valid explicit percentage wins`);
    assert.equal(parsed.hits[0].identity, 99, `${field}: hit explicit percentage`);
    assert.equal(derivedPident(parsed), "99", `${field}: derived explicit percentage`);
  }

  for (const [field, value] of [["pident", 0], ["identity_percent", 50], ["percent_identity", 99]]) {
    assert.equal(parsedWith(field, value).hits[0].hsps[0].identity, value);
  }
});
