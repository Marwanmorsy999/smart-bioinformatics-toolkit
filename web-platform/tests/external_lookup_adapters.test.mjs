// PDB, Reactome, Ensembl and Open Targets lookups. Offline: fixtures are
// trimmed from real responses captured on 2026-12-22.
import test from "node:test";
import assert from "node:assert/strict";
import { executeTool } from "../functions/api/assistant/tools.js";
import { createExternalRegistry, EXTERNAL_TOOL_META } from "../providers/external/index.js";

const EGFR = "ENSG00000146648";
const json = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
const pdbEntry = {
  struct: { title: "TUMOR SUPPRESSOR P53 COMPLEXED WITH DNA" }, exptl: [{ method: "X-RAY DIFFRACTION" }],
  rcsb_entry_info: { resolution_combined: [2.2], polymer_composition: "protein/NA", molecular_weight: 86.84, nonpolymer_bound_components: ["ZN"] },
  rcsb_accession_info: { initial_release_date: "1995-07-11T00:00:00.000+00:00" },
  rcsb_primary_citation: { title: "Crystal structure", journal_abbrev: "Science", year: 1994, pdbx_database_id_PubMed: 8023157 }
};

async function run(name, args, handler) {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url: String(url), init }); return handler(String(url), init); };
  const result = await executeTool(name, args, { env: {}, fetch });
  return { result, calls, data: result.output?.external };
}

test("every lookup identifies itself, uses a fixed HTTPS host and declares its destination", async () => {
  const cases = {
    "structure.pdb": { pdb_id: "1TUP" }, "structure.alphafold": { accession: "P69905" }, "pathway.reactome": { query: "apoptosis" },
    "gene.ensembl": { symbol: "TP53" }, "variant.ensembl": { rsid: "rs28934578" }, "target.open_targets": { gene: "EGFR" }, "drug.open_targets": { drug: "gefitinib" }
  };
  const hosts = new Set(["data.rcsb.org", "alphafold.ebi.ac.uk", "reactome.org", "rest.ensembl.org", "api.platform.opentargets.org"]);
  for (const [name, args] of Object.entries(cases)) {
    const { calls } = await run(name, args, () => json({}, 404));
    assert.ok(calls.length, name);
    for (const { url, init } of calls) {
      assert.equal(new URL(url).protocol, "https:");
      assert.ok(hosts.has(new URL(url).host), url);
      assert.match(init.headers["User-Agent"], /^SmartBioinformaticsToolkit\//);
    }
    assert.ok(EXTERNAL_TOOL_META[name].destination);
  }
});

test("PDB returns one entry with its measured values", async () => {
  const { data, result } = await run("structure.pdb", { pdb_id: "1tup" }, () => json(pdbEntry));
  assert.deepEqual(data.structures[0], {
    pdb_id: "1TUP", title: "TUMOR SUPPRESSOR P53 COMPLEXED WITH DNA", methods: ["X-RAY DIFFRACTION"], resolution_angstrom: 2.2,
    composition: "protein/NA", molecular_weight_kda: 86.84, bound_components: ["ZN"], released: "1995-07-11",
    citation: { title: "Crystal structure", journal: "Science", year: 1994, pmid: "8023157", doi: null }, url: "https://www.rcsb.org/structure/1TUP"
  });
  assert.match(result.result_card.summary, /1TUP 2\.2 Å x-ray/);
});

test("PDB search reports partial detail failures, and zero matches as not found", async () => {
  const { data, calls } = await run("structure.pdb", { uniprot_accession: "P04637" }, (url) => url.includes("search.rcsb.org")
    ? json({ total_count: 323, result_set: [{ identifier: "1TUP" }, { identifier: "2AAA" }] })
    : url.endsWith("2AAA") ? json({}, 404) : json(pdbEntry));
  assert.equal(JSON.parse(calls[0].init.body).query.parameters.value, "P04637");
  assert.equal(data.total_matches, 323);
  assert.deepEqual(data.structures.map((item) => item.pdb_id), ["1TUP"]);
  assert.deepEqual(data.details_missing_for, ["2AAA"]);
  assert.equal((await run("structure.pdb", { query: "zzqq" }, () => json(null, 204))).result.error.code, "not_found");
});

test("lookups that need exactly one input reject none or several before any request", async () => {
  for (const [name, both] of [["structure.pdb", { pdb_id: "1TUP", query: "p53" }], ["pathway.reactome", { query: "apoptosis", pathway_id: "R-HSA-1" }]]) {
    for (const args of [{}, both]) {
      const { result, calls } = await run(name, args, () => json({}));
      assert.equal(result.error.code, "invalid_arguments");
      assert.equal(calls.length, 0);
    }
  }
});

test("Reactome strips highlight markup and reports zero matches plainly", async () => {
  const { data } = await run("pathway.reactome", { query: "apoptosis" }, () => json({ numberOfMatches: 194, results: [{ entries: [
    { stId: "R-HSA-109581", name: "<span class=\"highlighting\" >Apoptosis</span>", species: ["Homo sapiens"], summation: "<b>Apoptosis</b> is" },
    { stId: "bad", name: "ignored" }] }] }));
  assert.equal(data.total_matches, 194);
  assert.deepEqual(data.pathways.map((item) => [item.id, item.name, item.summary]), [["R-HSA-109581", "Apoptosis", "Apoptosis is"]]);
  const none = await run("pathway.reactome", { uniprot_accession: "P00722" }, () => json({}, 404));
  assert.equal(none.result.error.message, "Reactome returned no matching human pathway.");
});

test("Ensembl variants keep ClinVar significance even when the effect service fails", async () => {
  const record = { name: "rs28934578", clinical_significance: ["pathogenic"], most_severe_consequence: "missense_variant",
    mappings: [{ allele_string: "C/A/G/T", location: "17:7675088-7675088", assembly_name: "GRCh38" }],
    phenotypes: [{ trait: "Colorectal Cancer", source: "ClinVar", risk_allele: "T" }, { trait: "Colorectal Cancer", source: "ClinVar", risk_allele: "A" }] };
  const effect = [{ transcript_consequences: [
    { canonical: 1, gene_symbol: "TP53", variant_allele: "T", hgvsp: "ENSP1:p.Arg175His", consequence_terms: ["missense_variant"] },
    { gene_symbol: "TP53", variant_allele: "T", hgvsp: "ENSP2:p.Arg43His" }] }];
  const full = await run("variant.ensembl", { rsid: "rs28934578" }, (url) => json(url.includes("/vep/") ? effect : record));
  assert.deepEqual(full.data.canonical_consequences.map((item) => item.protein_change), ["ENSP1:p.Arg175His"]);
  assert.equal(full.data.phenotype_count, 1);
  const partial = await run("variant.ensembl", { rsid: "rs28934578" }, (url) => url.includes("/vep/") ? json({}, 404) : json(record));
  assert.equal(partial.data.canonical_consequences, null);
  assert.deepEqual(partial.data.clinical_significance, ["pathogenic"]);
});

test("Ensembl's HTTP 400 for an unknown name is reported as not found", async () => {
  for (const [name, args] of [["gene.ensembl", { symbol: "NOTAGENE" }], ["variant.ensembl", { rsid: "rs999999999999" }]]) {
    assert.equal((await run(name, args, () => json({ error: "none" }, 400))).result.error.code, "not_found");
  }
});

const graph = (_, init) => {
  const { query, variables } = JSON.parse(init.body);
  if (query.includes("search(")) {
    const hits = variables.e[0] === "target"
      ? [{ id: "ENSG00000224057", object: { approvedSymbol: "EGFR-AS1" } }, { id: EGFR, object: { approvedSymbol: "EGFR" } }]
      : [{ id: "CHEMBL939", name: "GEFITINIB" }];
    return json({ data: { search: { hits } } });
  }
  if (query.includes("drug(chemblId")) {
    return json({ data: { drug: { id: "CHEMBL939", name: "GEFITINIB", maximumClinicalStage: "APPROVAL", mechanismsOfAction: { rows: [] }, indications: { rows: [] } } } });
  }
  const drug = (id, name, stage, linked = stage) => ({ maxClinicalStage: linked, drug: { id, name, maximumClinicalStage: stage, mechanismsOfAction: { rows: [
    { mechanismOfAction: "FLT3 inhibitor", targets: [{ id: "ENSG00000122025" }] }, { mechanismOfAction: "EGFR inhibitor", targets: [{ id: EGFR }] }] } } });
  return json({ data: { target: { id: EGFR, approvedSymbol: "EGFR", associatedDiseases: { count: 0, rows: [] },
    drugAndClinicalCandidates: { rows: [drug("CHEMBL3678958", "RUSERONTINIB", "PHASE_3"), drug("CHEMBL939", "GEFITINIB", "APPROVAL", "WITHDRAWAL")] } } } });
};

test("Open Targets picks the exact gene, orders by stage and reports this gene's mechanism", async () => {
  const { data, calls } = await run("target.open_targets", { gene: "egfr" }, graph);
  assert.equal(JSON.parse(calls[1].init.body).variables.id, EGFR);
  assert.deepEqual(data.drugs.map((item) => item.chembl_id), ["CHEMBL939", "CHEMBL3678958"]);
  // Real case: gefitinib is approved although its EGFR evidence row says WITHDRAWAL.
  assert.deepEqual([data.drugs[0].max_stage, data.drugs[0].stage_in_target_evidence], ["APPROVAL", "WITHDRAWAL"]);
  assert.equal(data.drugs[1].mechanism, "EGFR inhibitor");
  assert.match(data.stage_note, /not specific to the FDA/);
  assert.equal((await run("target.open_targets", { gene: "EGF" }, graph)).result.error.code, "not_found");
});

test("a brand name resolves to the real drug record and says the name differed", async () => {
  const { data } = await run("drug.open_targets", { drug: "Iressa" }, graph);
  assert.equal(data.chembl_id, "CHEMBL939");
  assert.equal(data.exact_name_match, false);
  const failed = await run("drug.open_targets", { drug: "gefitinib" }, () => json({ errors: [{ message: "x" }] }));
  assert.equal(failed.result.error.code, "provider_error");
});

test("each new service can be switched off by configuration", async () => {
  for (const [flag, name, args] of [["RCSB_PDB", "structure.pdb", { pdb_id: "1TUP" }], ["REACTOME", "pathway.reactome", { query: "apoptosis" }],
    ["ENSEMBL", "gene.ensembl", { symbol: "TP53" }], ["OPEN_TARGETS", "drug.open_targets", { drug: "gefitinib" }]]) {
    const result = await createExternalRegistry({ [`EXTERNAL_${flag}_ENABLED`]: "false" }).execute(name, args, {});
    assert.equal(result.execution_state, "unavailable");
  }
});
