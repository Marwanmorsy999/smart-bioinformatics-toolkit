// RCSB Protein Data Bank adapter — experimental structure records and search.
// Documented APIs: https://data.rcsb.org/ and https://search.rcsb.org/
// Read-only. Coordinates are linked, never downloaded into the model context.

import {
  asArray, asObject, assertInput, clampInt, ExternalServiceError, firstString, nowIso,
  requestExternal, resolveFetcher, safeString, timeoutFrom
} from "./contract.js";

export const SERVICE_ID = "rcsb_pdb";
const TOOL = "structure.pdb";
const ENTRY_URL = "https://data.rcsb.org/rest/v1/core/entry";
const SEARCH_URL = "https://search.rcsb.org/rcsbsearch/v2/query";
const UNIPROT_ATTRIBUTE = "rcsb_polymer_entity_container_identifiers.reference_sequence_identifiers.database_accession";

function normalizeEntry(id, raw) {
  const info = asObject(raw.rcsb_entry_info);
  const citation = asObject(raw.rcsb_primary_citation);
  const resolution = asArray(info.resolution_combined).filter(Number.isFinite);
  return {
    pdb_id: id,
    title: safeString(asObject(raw.struct).title, 300) || null,
    methods: asArray(raw.exptl).map((item) => safeString(asObject(item).method, 80)).filter(Boolean),
    resolution_angstrom: resolution.length ? Math.min(...resolution) : null,
    composition: safeString(info.polymer_composition, 80) || null,
    molecular_weight_kda: Number.isFinite(info.molecular_weight) ? info.molecular_weight : null,
    bound_components: asArray(info.nonpolymer_bound_components).map((item) => safeString(item, 20)).slice(0, 20),
    released: safeString(asObject(raw.rcsb_accession_info).initial_release_date, 10) || null,
    citation: citation.title ? {
      title: safeString(citation.title, 300), journal: safeString(citation.journal_abbrev, 100) || null,
      year: Number.isFinite(citation.year) ? citation.year : null,
      pmid: citation.pdbx_database_id_PubMed ? String(citation.pdbx_database_id_PubMed).slice(0, 12) : null,
      doi: safeString(citation.pdbx_database_id_DOI, 100) || null
    } : null,
    url: `https://www.rcsb.org/structure/${id}`
  };
}

export function createRcsbPdbAdapter(env = {}) {
  const disabled = env?.EXTERNAL_RCSB_PDB_ENABLED === "false";
  const timeoutMs = timeoutFrom(env);

  async function structure(args = {}, deps = {}) {
    const base = { service: SERVICE_ID, tool: TOOL, fetcher: resolveFetcher(env, deps), timeoutMs, attempts: 2, signal: deps.signal };
    const pdbId = firstString(args.pdb_id).toUpperCase();
    const accession = firstString(args.uniprot_accession).toUpperCase();
    const query = safeString(args.query, 200);
    assertInput([pdbId, accession, query].filter(Boolean).length === 1, {
      service: SERVICE_ID, tool: TOOL, message: "Provide exactly one of pdb_id, uniprot_accession or query."
    });
    const loadEntry = async (id) => {
      const { data } = await requestExternal({ ...base, url: `${ENTRY_URL}/${id}`, maxBytes: 4_000_000 });
      return normalizeEntry(id, asObject(data));
    };
    const provenance = (url) => ({ service: SERVICE_ID, source: "RCSB Protein Data Bank", url, retrieved_at: nowIso(deps.now) });
    if (pdbId) {
      assertInput(/^[0-9][A-Z0-9]{3}$/.test(pdbId), { service: SERVICE_ID, tool: TOOL, message: "A PDB ID has four characters, for example 1TUP." });
      return { total_matches: 1, structures: [await loadEntry(pdbId)], provenance: provenance(`${ENTRY_URL}/${pdbId}`) };
    }
    const limit = clampInt(args.limit, { fallback: 5, min: 1, max: 10 });
    const { data } = await requestExternal({
      ...base, url: SEARCH_URL, method: "POST", headers: { "Content-Type": "application/json" }, allowEmpty: true,
      body: JSON.stringify({
        query: accession
          ? { type: "terminal", service: "text", parameters: { attribute: UNIPROT_ATTRIBUTE, operator: "exact_match", value: accession } }
          : { type: "terminal", service: "full_text", parameters: { value: query } },
        return_type: "entry",
        request_options: {
          paginate: { start: 0, rows: limit },
          // For one protein the sharpest structures are the useful ones.
          ...(accession ? { sort: [{ sort_by: "rcsb_entry_info.resolution_combined", direction: "asc" }] } : {})
        }
      })
    });
    const ids = asArray(data?.result_set).map((item) => safeString(asObject(item).identifier, 12)).filter((id) => /^[A-Z0-9]{4,12}$/.test(id));
    if (!ids.length) {
      throw new ExternalServiceError({ service: SERVICE_ID, tool: TOOL, code: "not_found", message: "The Protein Data Bank returned no matching structure." });
    }
    const settled = await Promise.allSettled(ids.map(loadEntry));
    const structures = settled.filter((item) => item.status === "fulfilled").map((item) => item.value);
    if (!structures.length) throw settled[0].reason;
    return {
      total_matches: Number.isFinite(data.total_count) ? data.total_count : ids.length,
      order: accession ? "best resolution first" : "relevance",
      details_missing_for: ids.filter((id) => !structures.some((item) => item.pdb_id === id)),
      structures, provenance: provenance(SEARCH_URL)
    };
  }

  return {
    id: SERVICE_ID, name: "RCSB Protein Data Bank", homepage: "https://www.rcsb.org/",
    description: "Public experimental 3D structure records.",
    availability: () => ({ id: SERVICE_ID, available: !disabled, reason: disabled ? "disabled_by_configuration" : null, authentication_required: false }),
    tools: { [TOOL]: structure }
  };
}
