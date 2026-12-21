// UniProt REST adapter — retrieve a genuine UniProtKB record by accession.
// Documented API: https://www.uniprot.org/help/api
// Read-only. No API key is required. The returned sequence and annotations are
// copied from the response; nothing is inferred.

import {
  asArray, asObject, assertInput, clampInt, firstString, nowIso,
  requestExternal, safeString
} from "./contract.js";

export const SERVICE_ID = "uniprot";
const BASE_URL = "https://rest.uniprot.org";

function extractGoTerms(rawXrefs) {
  const terms = [];
  for (const xref of asArray(rawXrefs)) {
    const item = asObject(xref);
    if (firstString(item.database) !== "GO") continue;
    const props = asObject(item.properties);
    const term = firstString(item.id);
    if (!term) continue;
    terms.push({
      id: term,
      name: safeString(item.name ?? props.GoTerm, 200) || null,
      go_term: safeString(props.GoTerm, 120) || null,
      evidence: safeString(props.GoEvidenceType, 80) || null
    });
    if (terms.length >= 100) break;
  }
  return terms;
}

function extractFeatures(rawFeatures) {
  const features = [];
  for (const feature of asArray(rawFeatures)) {
    const item = asObject(feature);
    const type = firstString(item.type);
    if (!type) continue;
    const location = asObject(item.location);
    const start = asObject(location.start);
    const end = asObject(location.end);
    features.push({
      type: safeString(type, 80),
      start: Number.isFinite(start.value) ? start.value : null,
      end: Number.isFinite(end.value) ? end.value : null,
      description: safeString(item.description, 240) || null,
      feature_id: safeString(item.featureId, 80) || null
    });
    if (features.length >= 120) break;
  }
  return features;
}

function extractFunctionText(rawComments) {
  for (const comment of asArray(rawComments)) {
    const item = asObject(comment);
    if (firstString(item.commentType) !== "FUNCTION") continue;
    const texts = asArray(item.texts).map((text) => safeString(asObject(text).value, 1200)).filter(Boolean);
    if (texts.length) return texts;
  }
  return [];
}

export function createUniProtAdapter(env = {}) {
  const disabled = env?.EXTERNAL_UNIPROT_ENABLED === "false";
  const timeoutMs = clampInt(env?.EXTERNAL_HTTP_TIMEOUT_MS, { fallback: 15000, min: 1000, max: 30000 });

  function fetcher(deps = {}) {
    if (typeof deps.fetch === "function") return deps.fetch;
    if (typeof env?.FETCH_IMPL === "function") return env.FETCH_IMPL;
    return globalThis.fetch;
  }

  async function get(args = {}, deps = {}) {
    const accession = firstString(args.accession).toUpperCase();
    assertInput(/^[A-Z0-9][A-Z0-9-]{4,15}$/.test(accession), {
      service: SERVICE_ID, tool: "protein.uniprot",
      message: "Provide a UniProt accession (for example P69905)."
    });
    const url = `${BASE_URL}/uniprotkb/${encodeURIComponent(accession)}.json`;
    const { data } = await requestExternal({
      service: SERVICE_ID, tool: "protein.uniprot", fetcher: fetcher(deps), url,
      timeoutMs, attempts: 2, signal: deps.signal, maxBytes: 4_000_000
    });
    const record = asObject(data);
    const sequence = asObject(record.sequence);
    const organism = asObject(record.organism);
    const proteinDescription = asObject(record.proteinDescription);
    const recommended = asObject(proteinDescription.recommendedName);
    const proteinName = firstString(
      asObject(recommended.fullName).value,
      asObject(asArray(proteinDescription.alternativeNames)[0]).fullName?.value,
      asObject(proteinDescription.submissionNames?.[0]).fullName?.value,
      record.uniProtkbId
    );
    const genes = asArray(record.genes).map((gene) => {
      const item = asObject(gene);
      const nameValue = (value) => Array.isArray(value)
        ? asObject(value[0]).value : asObject(value).value;
      const orderedValue = (value) => Array.isArray(value)
        ? asObject(value[0]).value : asObject(value).value;
      return {
        gene_name: safeString(nameValue(item.geneName), 80) || null,
        ordered_locus_name: safeString(orderedValue(item.orderedLocusNames), 80) || null,
        synonyms: asArray(item.synonyms).map((syn) => safeString(asObject(syn).value ?? syn, 80)).filter(Boolean).slice(0, 10)
      };
    }).filter((gene) => gene.gene_name || gene.ordered_locus_name).slice(0, 10);
    return {
      accession: firstString(record.primaryAccession, accession),
      entry_name: safeString(record.uniProtkbId, 80) || null,
      protein_name: proteinName || null,
      organism: firstString(organism.scientificName) || null,
      taxon_id: Number.isFinite(organism.taxonId) ? organism.taxonId : null,
      genes,
      length: Number.isFinite(sequence.length) ? sequence.length : null,
      molecular_weight: Number.isFinite(sequence.molWeight) ? sequence.molWeight : null,
      sequence: typeof sequence.value === "string" ? sequence.value : null,
      function_notes: extractFunctionText(record.comments),
      go_terms: extractGoTerms(record.uniProtKBCrossReferences),
      features: extractFeatures(record.features),
      review_status: safeString(record.entryType, 80) || null,
      provenance: {
        service: SERVICE_ID,
        source: "UniProt REST API",
        url: `https://rest.uniprot.org/uniprotkb/${encodeURIComponent(accession)}.json`,
        retrieved_at: nowIso(deps.now)
      }
    };
  }

  return {
    id: SERVICE_ID,
    name: "UniProt",
    description: "Public UniProtKB protein record retrieval.",
    homepage: "https://www.uniprot.org/",
    availability() {
      if (disabled) return { id: SERVICE_ID, available: false, reason: "disabled_by_configuration" };
      return { id: SERVICE_ID, available: true, reason: null, authentication_required: false };
    },
    tools: { "protein.uniprot": get }
  };
}
