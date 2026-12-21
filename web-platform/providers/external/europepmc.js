// Europe PMC adapter — public scientific literature search and record lookup.
// Documented REST API: https://europepmc.org/RestfulWebService
// No API key is required for these read-only requests. Citations are built
// only from the retrieved record fields; missing fields remain null.

import {
  ExternalServiceError, asArray, asObject, assertInput, clampInt, firstString,
  nowIso, requestExternal, safeString
} from "./contract.js";

export const SERVICE_ID = "europepmc";

const BASE_URL = "https://www.ebi.ac.uk/europepmc/webservices/rest";

const SORT_MAP = Object.freeze({
  relevance: null,
  date: "P_PDATE_D desc",
  cited: "CITED desc"
});

function normalizeRecord(raw) {
  const item = asObject(raw);
  const id = firstString(item.id, item.pmid, item.doi);
  const source = firstString(item.source, item.pmid ? "MED" : "");
  const journal = firstString(
    item.journalTitle,
    item.journalInfo?.journal?.title,
    item.bookOrReportDetails?.publisher
  );
  return {
    id: id || null,
    source: source || null,
    pmid: firstString(item.pmid) || null,
    pmcid: firstString(item.pmcid) || null,
    doi: firstString(item.doi) || null,
    title: firstString(item.title) || null,
    authors: firstString(item.authorString) || null,
    journal: journal || null,
    year: firstString(String(item.pubYear ?? ""), String(item.firstPublicationDate ?? "").slice(0, 4)) || null,
    publication_type: firstString(item.pubTypeList?.pubType?.join?.(", "), item.pubType) || null,
    is_open_access: item.isOpenAccess === "Y" ? true : (item.isOpenAccess === "N" ? false : null),
    cited_by_count: Number.isFinite(item.citedByCount) ? item.citedByCount : null,
    abstract_preview: safeString(item.abstractText, 1200) || null,
    url: item.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(item.pmid)}/`
      : item.pmcid ? `https://europepmc.org/article/${encodeURIComponent(item.pmcid)}`
      : item.doi ? `https://doi.org/${encodeURIComponent(item.doi)}`
      : id ? `https://europepmc.org/article/${encodeURIComponent(source || "MED")}/${encodeURIComponent(id)}`
      : null
  };
}

export function createEuropePmcAdapter(env = {}) {
  const disabled = env?.EXTERNAL_EUROPEPMC_ENABLED === "false";
  const timeoutMs = clampInt(env?.EXTERNAL_HTTP_TIMEOUT_MS, { fallback: 15000, min: 1000, max: 30000 });

  function fetcher(deps = {}) {
    if (typeof deps.fetch === "function") return deps.fetch;
    if (typeof env?.FETCH_IMPL === "function") return env.FETCH_IMPL;
    return globalThis.fetch;
  }

  async function search(args = {}, deps = {}) {
    const query = safeString(args.query, 2000);
    assertInput(query.length >= 2, {
      service: SERVICE_ID, tool: "literature.search",
      message: "Provide a search query of at least 2 characters."
    });
    const limit = clampInt(args.limit, { fallback: 10, min: 1, max: 100 });
    const sortKey = typeof args.sort === "string" && Object.hasOwn(SORT_MAP, args.sort) ? args.sort : "relevance";
    const params = new URLSearchParams({
      query,
      format: "json",
      resultType: "core",
      pageSize: String(limit)
    });
    if (SORT_MAP[sortKey]) params.set("sort", SORT_MAP[sortKey]);
    const url = `${BASE_URL}/search?${params.toString()}`;
    const { data } = await requestExternal({
      service: SERVICE_ID, tool: "literature.search", fetcher: fetcher(deps), url,
      timeoutMs, attempts: 2, signal: deps.signal, maxBytes: 4_000_000
    });
    const resultList = asObject(data.resultList);
    const records = asArray(resultList.result).map(normalizeRecord).filter((item) => item.id || item.title);
    const hitCount = Number.isFinite(data.hitCount) ? data.hitCount : null;
    return {
      query,
      limit,
      sort: sortKey,
      total_matches: hitCount,
      returned: records.length,
      results: records,
      provenance: {
        service: SERVICE_ID,
        source: "Europe PMC REST API",
        endpoint: "search",
        retrieved_at: nowIso(deps.now),
        hit_count: hitCount
      }
    };
  }

  async function get(args = {}, deps = {}) {
    const id = safeString(args.id, 120);
    assertInput(/^[A-Za-z0-9._/:()-]{1,100}$/.test(id), {
      service: SERVICE_ID, tool: "literature.get",
      message: "Provide a valid Europe PMC record id, PMID, PMCID or DOI."
    });
    const source = typeof args.source === "string" && ["MED", "PMC", "AGR", "PPR", "PAT", "HIR", "DOI", "CTI"].includes(args.source)
      ? args.source : null;
    const query = source ? `EXT_ID:${id} AND SRC:${source}` : `EXT_ID:${id}`;
    const params = new URLSearchParams({ query, format: "json", resultType: "core", pageSize: "5" });
    const url = `${BASE_URL}/search?${params.toString()}`;
    const { data } = await requestExternal({
      service: SERVICE_ID, tool: "literature.get", fetcher: fetcher(deps), url,
      timeoutMs, attempts: 2, signal: deps.signal, maxBytes: 4_000_000
    });
    const records = asArray(asObject(data.resultList).result).map(normalizeRecord).filter((item) => item.id || item.title);
    if (!records.length) {
      throw new ExternalServiceError({
        service: SERVICE_ID, tool: "literature.get", code: "not_found",
        message: "No matching Europe PMC record was found for that identifier."
      });
    }
    // Prefer an exact identifier match when the service returns several hits.
    const match = records.find((item) => [item.id, item.pmid, item.pmcid, item.doi]
      .some((value) => typeof value === "string" && value.toLowerCase() === id.toLowerCase())) ?? records[0];
    return {
      record: match,
      provenance: {
        service: SERVICE_ID,
        source: "Europe PMC REST API",
        endpoint: "search",
        retrieved_at: nowIso(deps.now)
      }
    };
  }

  return {
    id: SERVICE_ID,
    name: "Europe PMC",
    description: "Public scientific literature search and record retrieval.",
    homepage: "https://europepmc.org/",
    availability() {
      if (disabled) return { id: SERVICE_ID, available: false, reason: "disabled_by_configuration" };
      return { id: SERVICE_ID, available: true, reason: null, authentication_required: false };
    },
    tools: {
      "literature.search": search,
      "literature.get": get
    }
  };
}
