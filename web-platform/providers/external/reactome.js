// Reactome adapter — curated human pathways.
// Documented API: https://reactome.org/dev/content-service

import {
  asArray, asObject, assertInput, clampInt, ExternalServiceError, firstString, nowIso,
  plainText, requestExternal, resolveFetcher, safeString, timeoutFrom
} from "./contract.js";

export const SERVICE_ID = "reactome";
const TOOL = "pathway.reactome";
const BASE_URL = "https://reactome.org/ContentService";

export function createReactomeAdapter(env = {}) {
  const disabled = env?.EXTERNAL_REACTOME_ENABLED === "false";
  const timeoutMs = timeoutFrom(env);

  async function pathway(args = {}, deps = {}) {
    const accession = firstString(args.uniprot_accession).toUpperCase();
    const query = safeString(args.query, 200);
    const id = firstString(args.pathway_id).toUpperCase();
    assertInput([accession, query, id].filter(Boolean).length === 1, {
      service: SERVICE_ID, tool: TOOL, message: "Provide exactly one of uniprot_accession, query or pathway_id."
    });
    const limit = clampInt(args.limit, { fallback: 20, min: 1, max: 60 });
    const url = accession
      ? `${BASE_URL}/data/mapping/UniProt/${encodeURIComponent(accession)}/pathways?species=9606`
      : id ? `${BASE_URL}/data/query/${encodeURIComponent(id)}`
        : `${BASE_URL}/search/query?${new URLSearchParams({ query, species: "Homo sapiens", types: "Pathway", cluster: "true", rows: String(limit) })}`;
    const missing = "Reactome returned no matching human pathway.";
    const { data } = await requestExternal({
      service: SERVICE_ID, tool: TOOL, fetcher: resolveFetcher(env, deps), url, timeoutMs, attempts: 2, signal: deps.signal, maxBytes: 4_000_000
    }).catch((error) => {
      // Reactome reports zero matches as HTTP 404.
      if (error?.status !== 404) throw error;
      throw new ExternalServiceError({ service: SERVICE_ID, tool: TOOL, code: "not_found", status: 404, message: missing });
    });
    const items = accession ? asArray(data) : id ? [data] : asArray(data.results).flatMap((group) => asArray(asObject(group).entries));
    const pathways = items.map(asObject).filter((item) => /^R-[A-Z]{3}-\d+$/.test(item.stId ?? "")).map((item) => ({
      id: item.stId,
      name: plainText(item.displayName ?? item.name, 240) || null,
      species: safeString(item.speciesName ?? asArray(item.species)[0], 80) || null,
      disease_pathway: typeof item.isInDisease === "boolean" ? item.isInDisease : null,
      summary: plainText(item.summation?.[0]?.text ?? (typeof item.summation === "string" ? item.summation : ""), id ? 1500 : 300) || null,
      url: `https://reactome.org/content/detail/${item.stId}`
    }));
    if (!pathways.length) {
      throw new ExternalServiceError({ service: SERVICE_ID, tool: TOOL, code: "not_found", message: missing });
    }
    return {
      species_scope: id ? null : "Homo sapiens",
      total_matches: Number.isFinite(data.numberOfMatches) ? data.numberOfMatches : pathways.length,
      truncated: pathways.length > limit,
      pathways: pathways.slice(0, limit),
      provenance: { service: SERVICE_ID, source: "Reactome Content Service", url, retrieved_at: nowIso(deps.now) }
    };
  }

  return {
    id: SERVICE_ID, name: "Reactome", homepage: "https://reactome.org/",
    description: "Public curated biological pathways.",
    availability: () => ({ id: SERVICE_ID, available: !disabled, reason: disabled ? "disabled_by_configuration" : null, authentication_required: false }),
    tools: { [TOOL]: pathway }
  };
}
