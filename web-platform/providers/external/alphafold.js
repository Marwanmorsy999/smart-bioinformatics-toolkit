// AlphaFold DB adapter — retrieve predicted structure metadata for a UniProt
// accession. Documented API: https://alphafold.ebi.ac.uk/api-docs
// Read-only. The adapter returns structure metadata and download URLs; it does
// not download the (large) coordinate file into the model context.

import {
  asArray, asObject, assertInput, clampInt, firstString, nowIso,
  requestExternal, safeString
} from "./contract.js";

export const SERVICE_ID = "alphafold";
const BASE_URL = "https://alphafold.ebi.ac.uk/api";

export function createAlphaFoldAdapter(env = {}) {
  const disabled = env?.EXTERNAL_ALPHAFOLD_ENABLED === "false";
  const timeoutMs = clampInt(env?.EXTERNAL_HTTP_TIMEOUT_MS, { fallback: 15000, min: 1000, max: 30000 });

  function fetcher(deps = {}) {
    if (typeof deps.fetch === "function") return deps.fetch;
    if (typeof env?.FETCH_IMPL === "function") return env.FETCH_IMPL;
    return globalThis.fetch;
  }

  async function prediction(args = {}, deps = {}) {
    const accession = firstString(args.accession).toUpperCase();
    assertInput(/^[A-Z0-9][A-Z0-9-]{4,15}$/.test(accession), {
      service: SERVICE_ID, tool: "structure.alphafold",
      message: "Provide a UniProt accession (for example P69905)."
    });
    const url = `${BASE_URL}/prediction/${encodeURIComponent(accession)}`;
    const { data } = await requestExternal({
      service: SERVICE_ID, tool: "structure.alphafold", fetcher: fetcher(deps), url,
      timeoutMs, attempts: 2, signal: deps.signal, maxBytes: 6_000_000
    });
    const records = (Array.isArray(data) ? data : [data]).map((item) => asObject(item))
      .filter((item) => firstString(item.entryId, item.uniProtAccession));
    assertInput(records.length > 0, {
      service: SERVICE_ID, tool: "structure.alphafold", code: "not_found",
      message: "AlphaFold DB returned no structure prediction for that accession."
    });
    const best = records.find((item) => firstString(item.entryId).toUpperCase().startsWith(accession + "-F1"))
      ?? records[0];
    const sequence = typeof best.sequence === "string" ? best.sequence : "";
    return {
      accession,
      entry_id: safeString(best.entryId, 80) || null,
      uniprot_accession: safeString(best.uniProtAccession, 40) || accession,
      description: safeString(best.uniprotDescription, 240) || null,
      organism: safeString(best.organismScientificName, 200) || null,
      gene: safeString(best.gene, 80) || null,
      taxon_id: Number.isFinite(best.taxId) ? best.taxId : null,
      sequence_length: sequence.length || null,
      global_confidence_plddt: Number.isFinite(best.globalMetricValue) ? best.globalMetricValue : null,
      model_created: safeString(best.modelCreatedDate, 40) || null,
      latest_version: Number.isFinite(best.latestVersion) ? best.latestVersion : null,
      pdb_url: typeof best.pdbUrl === "string" && best.pdbUrl.startsWith("https://") ? best.pdbUrl : null,
      cif_url: typeof best.cifUrl === "string" && best.cifUrl.startsWith("https://") ? best.cifUrl : null,
      bcif_url: typeof best.bcifUrl === "string" && best.bcifUrl.startsWith("https://") ? best.bcifUrl : null,
      pae_image_url: typeof best.paeImageUrl === "string" && best.paeImageUrl.startsWith("https://") ? best.paeImageUrl : null,
      available_isoforms: records.length,
      provenance: {
        service: SERVICE_ID,
        source: "AlphaFold DB API",
        url,
        retrieved_at: nowIso(deps.now)
      }
    };
  }

  return {
    id: SERVICE_ID,
    name: "AlphaFold DB",
    description: "Public predicted protein structure metadata retrieval.",
    homepage: "https://alphafold.ebi.ac.uk/",
    availability() {
      if (disabled) return { id: SERVICE_ID, available: false, reason: "disabled_by_configuration" };
      return { id: SERVICE_ID, available: true, reason: null, authentication_required: false };
    },
    tools: { "structure.alphafold": prediction }
  };
}
