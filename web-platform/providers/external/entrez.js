// NCBI Entrez E-utilities adapter — read-only public record search/summary.
// Documented API: https://www.ncbi.nlm.nih.gov/books/NBK25500/
// Uses the operator-configured NCBI tool name and contact email when present.
// This adapter never submits a BLAST job; BLAST execution stays behind the
// existing consent-gated /api/blast flow.

import {
  asArray, asObject, assertInput, clampInt, firstString, nowIso,
  requestExternal, safeString
} from "./contract.js";

export const SERVICE_ID = "ncbi_entrez";
const BASE_URL = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
const DATABASES = Object.freeze(["pubmed", "nucleotide", "protein", "taxonomy", "gene"]);

function summarize(database, raw) {
  const item = asObject(raw);
  const base = {
    uid: firstString(String(item.uid ?? ""), "") || null,
    title: safeString(item.title ?? item.caption ?? item.scientificname, 300) || null,
    caption: safeString(item.caption, 80) || null
  };
  if (database === "pubmed") {
    return {
      ...base,
      pmid: base.uid,
      authors: asArray(item.authors).slice(0, 12).map((a) => safeString(asObject(a).name, 100)).filter(Boolean),
      journal: safeString(item.fulljournalname ?? item.source, 200) || null,
      pubdate: safeString(item.pubdate, 40) || null,
      doi: firstString(asArray(item.articleids).find((x) => asObject(x).idtype === "doi")?.value) || null,
      url: base.uid ? `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(base.uid)}/` : null
    };
  }
  if (database === "taxonomy") {
    return {
      ...base,
      taxid: firstString(String(item.taxid ?? base.uid ?? "")) || null,
      rank: safeString(item.rank, 40) || null,
      common_name: safeString(item.commonname, 120) || null,
      scientific_name: safeString(item.scientificname, 200) || null
    };
  }
  if (database === "gene") {
    return {
      ...base,
      gene_id: base.uid,
      description: safeString(item.description, 240) || null,
      organism: safeString(item.organism?.scientificname ?? item.organism, 200) || null,
      chromosome: safeString(item.chromosome, 40) || null
    };
  }
  return {
    ...base,
    accession: safeString(item.caption ?? item.accessionversion, 80) || null,
    description: safeString(item.title, 300) || null,
    organism: safeString(item.organism, 200) || null,
    length: Number.isFinite(item.slen) ? item.slen : null,
    updated: safeString(item.updatedate ?? item.createdate, 40) || null
  };
}

export function createNcbiEntrezAdapter(env = {}) {
  const disabled = env?.EXTERNAL_NCBI_ENABLED === "false";
  const timeoutMs = clampInt(env?.EXTERNAL_HTTP_TIMEOUT_MS, { fallback: 15000, min: 1000, max: 30000 });
  const toolName = safeString(env?.NCBI_TOOL, 60) || "smart-bioinformatics-ai";
  const email = safeString(env?.NCBI_TOOL_EMAIL ?? env?.NCBI_EMAIL, 120);
  const apiKey = safeString(env?.NCBI_API_KEY, 120);

  function fetcher(deps = {}) {
    if (typeof deps.fetch === "function") return deps.fetch;
    if (typeof env?.FETCH_IMPL === "function") return env.FETCH_IMPL;
    return globalThis.fetch;
  }

  function commonParams() {
    const params = { tool: toolName, retmode: "json" };
    if (email) params.email = email;
    if (apiKey) params.api_key = apiKey;
    return params;
  }

  async function entrez(args = {}, deps = {}) {
    const database = firstString(args.database).toLowerCase();
    assertInput(DATABASES.includes(database), {
      service: SERVICE_ID, tool: "ncbi.entrez",
      message: `Choose a supported NCBI database: ${DATABASES.join(", ")}.`
    });
    const term = safeString(args.term, 500);
    assertInput(term.length >= 2, {
      service: SERVICE_ID, tool: "ncbi.entrez", message: "Provide a search term of at least 2 characters."
    });
    const retmax = clampInt(args.retmax, { fallback: 10, min: 1, max: 100 });
    const searchParams = new URLSearchParams({
      db: database, term, retmax: String(retmax), ...commonParams()
    });
    const searchUrl = `${BASE_URL}/esearch.fcgi?${searchParams.toString()}`;
    const { data: searchData } = await requestExternal({
      service: SERVICE_ID, tool: "ncbi.entrez", fetcher: fetcher(deps), url: searchUrl,
      timeoutMs, attempts: 3, retryDelayMs: 1100, signal: deps.signal, maxBytes: 2_000_000
    });
    const esearch = asObject(asObject(searchData).esearchresult);
    const ids = asArray(esearch.idlist).map((id) => safeString(String(id), 40)).filter(Boolean);
    const count = Number.isFinite(Number(esearch.count)) ? Number(esearch.count) : ids.length;
    let summaries = [];
    let summaryProvenance = null;
    if (ids.length) {
      const summaryParams = new URLSearchParams({
        db: database, id: ids.join(","), ...commonParams()
      });
      const summaryUrl = `${BASE_URL}/esummary.fcgi?${summaryParams.toString()}`;
      const { data: summaryData } = await requestExternal({
        service: SERVICE_ID, tool: "ncbi.entrez", fetcher: fetcher(deps), url: summaryUrl,
        timeoutMs, attempts: 3, retryDelayMs: 1100, signal: deps.signal, maxBytes: 4_000_000
      });
      const result = asObject(asObject(summaryData).result);
      summaryProvenance = summaryUrl;
      summaries = ids.map((id) => summarize(database, result[id] ?? {})).filter((item) => item.uid || item.title);
    }
    return {
      database,
      term,
      total_matches: count,
      returned: summaries.length,
      ids,
      summaries,
      provenance: {
        service: SERVICE_ID,
        source: "NCBI Entrez E-utilities",
        url: searchUrl,
        summary_url: summaryProvenance,
        retrieved_at: nowIso(deps.now)
      }
    };
  }

  return {
    id: SERVICE_ID,
    name: "NCBI Entrez",
    description: "Public read-only NCBI Entrez record search and summaries.",
    homepage: "https://www.ncbi.nlm.nih.gov/",
    availability() {
      if (disabled) return { id: SERVICE_ID, available: false, reason: "disabled_by_configuration" };
      return {
        id: SERVICE_ID, available: true, reason: null,
        authentication_required: false,
        contact_configured: Boolean(email),
        api_key_configured: Boolean(apiKey)
      };
    },
    tools: { "ncbi.entrez": entrez }
  };
}
