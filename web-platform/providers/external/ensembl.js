// Ensembl REST adapter — human genes and variants.
// Documented API: https://rest.ensembl.org/

import {
  asArray, asObject, assertInput, ExternalServiceError, firstString, nowIso,
  requestExternal, resolveFetcher, safeString, timeoutFrom
} from "./contract.js";

export const SERVICE_ID = "ensembl";
const BASE_URL = "https://rest.ensembl.org";

export function createEnsemblAdapter(env = {}) {
  const disabled = env?.EXTERNAL_ENSEMBL_ENABLED === "false";
  const timeoutMs = timeoutFrom(env);

  // Ensembl answers an unknown symbol or variant with HTTP 400.
  async function load(tool, path, deps, missing, maxBytes = 2_000_000) {
    try {
      const { data } = await requestExternal({
        service: SERVICE_ID, tool, fetcher: resolveFetcher(env, deps), url: BASE_URL + path,
        timeoutMs, attempts: 2, signal: deps.signal, maxBytes
      });
      return data;
    } catch (error) {
      if (error instanceof ExternalServiceError && error.status === 400) {
        throw new ExternalServiceError({ service: SERVICE_ID, tool, code: "not_found", status: 400, message: missing });
      }
      throw error;
    }
  }
  const provenance = (path, deps) => ({
    service: SERVICE_ID, source: "Ensembl REST API", url: BASE_URL + path, retrieved_at: nowIso(deps.now)
  });

  async function gene(args = {}, deps = {}) {
    const symbol = firstString(args.symbol);
    assertInput(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(symbol), {
      service: SERVICE_ID, tool: "gene.ensembl", message: "Provide a human gene symbol, for example TP53."
    });
    const path = `/lookup/symbol/homo_sapiens/${encodeURIComponent(symbol)}`;
    const data = asObject(await load("gene.ensembl", path, deps, `Ensembl has no human gene with the symbol ${symbol}.`));
    assertInput(data.id, { service: SERVICE_ID, tool: "gene.ensembl", code: "malformed_response", message: "Ensembl returned no gene identifier." });
    return {
      ensembl_id: safeString(data.id, 40), symbol: safeString(data.display_name, 40) || symbol,
      description: safeString(data.description, 240) || null, biotype: safeString(data.biotype, 60) || null,
      assembly: safeString(data.assembly_name, 40) || null, chromosome: safeString(data.seq_region_name, 40) || null,
      start: Number.isFinite(data.start) ? data.start : null, end: Number.isFinite(data.end) ? data.end : null,
      strand: data.strand === 1 ? "+" : data.strand === -1 ? "-" : null,
      canonical_transcript: safeString(data.canonical_transcript, 40) || null,
      url: `https://www.ensembl.org/Homo_sapiens/Gene/Summary?g=${encodeURIComponent(safeString(data.id, 40))}`,
      provenance: provenance(path, deps)
    };
  }

  async function variant(args = {}, deps = {}) {
    const tool = "variant.ensembl";
    const id = firstString(args.rsid).toLowerCase();
    assertInput(/^rs\d{1,15}$/.test(id), { service: SERVICE_ID, tool, message: "Provide a dbSNP ID, for example rs28934578." });
    const path = `/variation/human/${id}?phenotypes=1`;
    const [record, effects] = await Promise.all([
      load(tool, path, deps, `Ensembl has no human variant ${id}.`),
      // Consequences are an addition; the variant record stands without them.
      load(tool, `/vep/human/id/${id}?canonical=1&hgvs=1`, deps, "", 6_000_000).catch(() => null)
    ]);
    const data = asObject(record);
    const phenotypes = new Map();
    for (const item of asArray(data.phenotypes).map(asObject)) {
      const trait = safeString(item.trait, 200);
      if (trait && !phenotypes.has(trait)) phenotypes.set(trait, { trait, source: safeString(item.source, 60) || null, risk_allele: safeString(item.risk_allele, 40) || null });
    }
    const consequences = effects === null ? null : asArray(asObject(asArray(effects)[0]).transcript_consequences)
      .map(asObject).filter((item) => item.canonical === 1 && item.hgvsp).slice(0, 12).map((item) => ({
        gene: safeString(item.gene_symbol, 40) || null, allele: safeString(item.variant_allele, 40) || null,
        protein_change: safeString(item.hgvsp, 120), coding_change: safeString(item.hgvsc, 120) || null,
        effects: asArray(item.consequence_terms).map((term) => safeString(term, 60)).slice(0, 5), impact: safeString(item.impact, 20) || null
      }));
    const mapping = asObject(asArray(data.mappings)[0]);
    return {
      rsid: safeString(data.name, 40) || id,
      alleles: safeString(mapping.allele_string, 120) || null, location: safeString(mapping.location, 80) || null,
      assembly: safeString(mapping.assembly_name, 40) || null,
      most_severe_consequence: safeString(data.most_severe_consequence, 80) || null,
      clinical_significance: asArray(data.clinical_significance).map((item) => safeString(item, 60)),
      clinical_significance_note: "Reported for the variant site across all its alleles, as submitted to ClinVar and collected by Ensembl. Research information, not a diagnosis.",
      minor_allele_frequency: Number.isFinite(data.MAF) ? data.MAF : null,
      canonical_consequences: consequences,
      phenotype_count: phenotypes.size, phenotypes: [...phenotypes.values()].slice(0, 15),
      url: `https://www.ensembl.org/Homo_sapiens/Variation/Explore?v=${id}`,
      provenance: provenance(path, deps)
    };
  }

  return {
    id: SERVICE_ID, name: "Ensembl", homepage: "https://www.ensembl.org/",
    description: "Public human gene and variant records, including ClinVar significance.",
    availability: () => ({ id: SERVICE_ID, available: !disabled, reason: disabled ? "disabled_by_configuration" : null, authentication_required: false }),
    tools: { "gene.ensembl": gene, "variant.ensembl": variant }
  };
}
