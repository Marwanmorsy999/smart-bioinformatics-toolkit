// InterPro API adapter — read genuine precomputed InterPro entry matches for a
// UniProt protein, or an InterPro entry description. Documented API:
// https://github.com/ProteinsWebTeam/interpro7-api (api.interpro.org docs).
// Read-only; this adapter does NOT submit an InterProScan job.

import {
  asArray, asObject, assertInput, clampInt, firstString, nowIso,
  requestExternal, safeString
} from "./contract.js";

export const SERVICE_ID = "interpro";
const BASE_URL = "https://www.ebi.ac.uk/interpro/api";

function normalizeEntry(raw) {
  const item = asObject(raw);
  const metadata = asObject(item.metadata);
  const proteins = asArray(item.proteins);
  const locations = [];
  for (const protein of proteins) {
    const p = asObject(protein);
    const entryProtein = asObject(p.entry_protein_locations);
    const fragments = asArray(entryProtein.fragments ?? p.entry_protein_locations);
    for (const fragment of fragments) {
      const f = asObject(fragment);
      locations.push({
        protein_length: Number.isFinite(p.protein_length) ? p.protein_length : null,
        start: Number.isFinite(f.start) ? f.start : null,
        end: Number.isFinite(f.end) ? f.end : null,
        score: Number.isFinite(f.score) ? f.score : null
      });
      if (locations.length >= 20) break;
    }
    if (locations.length >= 20) break;
  }
  return {
    accession: firstString(metadata.accession) || null,
    name: safeString(metadata.name, 200) || null,
    type: safeString(metadata.type, 80) || null,
    source_database: safeString(metadata.source_database, 60) || null,
    integrated: metadata.integrated ?? null,
    member_database: safeString(metadata.member_database, 60) || null,
    matched_locations: locations,
    protein_count: proteins.length
  };
}

export function createInterProAdapter(env = {}) {
  const disabled = env?.EXTERNAL_INTERPRO_ENABLED === "false";
  const timeoutMs = clampInt(env?.EXTERNAL_HTTP_TIMEOUT_MS, { fallback: 15000, min: 1000, max: 30000 });

  function fetcher(deps = {}) {
    if (typeof deps.fetch === "function") return deps.fetch;
    if (typeof env?.FETCH_IMPL === "function") return env.FETCH_IMPL;
    return globalThis.fetch;
  }

  async function proteinEntries(args = {}, deps = {}) {
    const accession = firstString(args.accession).toUpperCase();
    assertInput(/^[A-Z0-9][A-Z0-9-]{4,15}$/.test(accession), {
      service: SERVICE_ID, tool: "protein.interpro",
      message: "Provide a UniProt accession (for example P69905) or an InterPro entry (IPR...)."
    });
    const pageSize = 200;
    const maxPages = 3; // bounded pagination; truncated flag is reported honestly
    let next = null;
    let page = 0;
    const entries = [];
    let total = null;
    let firstUrl = null;
    do {
      const url = next || `${BASE_URL}/entry/interpro/protein/uniprot/${encodeURIComponent(accession)}/?page_size=${pageSize}`;
      if (!firstUrl) firstUrl = url;
      const { data } = await requestExternal({
        service: SERVICE_ID, tool: "protein.interpro", fetcher: fetcher(deps), url,
        timeoutMs, attempts: 2, signal: deps.signal, maxBytes: 6_000_000
      });
      const body = asObject(data);
      const metadata = asObject(body.metadata);
      if (Number.isFinite(metadata.count) && total === null) total = metadata.count;
      for (const result of asArray(body.results)) {
        const normalized = normalizeEntry(result);
        if (normalized.accession || normalized.name) entries.push(normalized);
      }
      next = typeof metadata.next === "string" && metadata.next.startsWith("https://") ? metadata.next : null;
      page += 1;
    } while (next && page < maxPages);
    if (!entries.length && total === 0) {
      return {
        accession,
        entry_count: 0,
        entries: [],
        truncated: false,
        note: "InterPro returned no precomputed entry matches for this accession.",
        provenance: {
          service: SERVICE_ID, source: "InterPro API", url: firstUrl,
          retrieved_at: nowIso(deps.now)
        }
      };
    }
    return {
      accession,
      entry_count: total ?? entries.length,
      returned: entries.length,
      entries,
      truncated: Boolean(next),
      note: "Precomputed InterPro member-database matches retrieved from the public API. This is not an executed InterProScan job.",
      provenance: {
        service: SERVICE_ID,
        source: "InterPro API",
        url: firstUrl,
        retrieved_at: nowIso(deps.now)
      }
    };
  }

  async function entryDetails(args = {}, deps = {}) {
    const entry = firstString(args.entry).toUpperCase();
    assertInput(/^IPR\d{6}$/.test(entry), {
      service: SERVICE_ID, tool: "protein.interpro",
      message: "Provide an InterPro entry accession (for example IPR000001)."
    });
    const url = `${BASE_URL}/entry/interpro/${encodeURIComponent(entry)}/`;
    const { data } = await requestExternal({
      service: SERVICE_ID, tool: "protein.interpro", fetcher: fetcher(deps), url,
      timeoutMs, attempts: 2, signal: deps.signal, maxBytes: 4_000_000
    });
    const body = asObject(data);
    const metadata = asObject(body.metadata);
    const signatures = asArray(metadata.member_databases ?? body.member_databases ?? [])
      .map((item) => {
        const sig = asObject(item);
        return {
          database: safeString(sig.database ?? sig.name, 80) || null,
          signatures: asArray(sig.entry_protein_locations).length ? undefined : undefined
        };
      }).filter((item) => item.database);
    return {
      entry: firstString(metadata.accession, entry),
      name: safeString(metadata.name, 200) || null,
      type: safeString(metadata.type, 80) || null,
      description: asArray(metadata.description)
        .map((part) => safeString(part, 1000)).filter(Boolean).slice(0, 4),
      member_databases: signatures,
      go_terms: asArray(metadata.go_terms).map((term) => {
        const t = asObject(term);
        return { id: firstString(t.identifier ?? t.id) || null, name: safeString(t.name, 160) || null };
      }).filter((term) => term.id).slice(0, 60),
      provenance: {
        service: SERVICE_ID, source: "InterPro API",
        url: `https://www.ebi.ac.uk/interpro/entry/InterPro/${encodeURIComponent(entry)}/`,
        retrieved_at: nowIso(deps.now)
      }
    };
  }

  async function query(args = {}, deps = {}) {
    const hasAccession = firstString(args.accession).length > 0;
    const hasEntry = firstString(args.entry).length > 0;
    assertInput(hasAccession !== hasEntry, {
      service: SERVICE_ID, tool: "protein.interpro",
      message: "Provide exactly one of: a UniProt accession, or an InterPro entry accession (IPR...)."
    });
    return hasEntry ? entryDetails(args, deps) : proteinEntries(args, deps);
  }

  return {
    id: SERVICE_ID,
    name: "InterPro",
    description: "Public InterPro entry and precomputed protein match retrieval.",
    homepage: "https://www.ebi.ac.uk/interpro/",
    availability() {
      if (disabled) return { id: SERVICE_ID, available: false, reason: "disabled_by_configuration" };
      return { id: SERVICE_ID, available: true, reason: null, authentication_required: false };
    },
    tools: { "protein.interpro": query }
  };
}
