// Assistant-callable external scientific tools.
//
// This module adapts the external service registry into the same OpenAI
// function-definition and tool-result contract used by the existing assistant
// tool loop. It performs strict argument validation, bounded model-facing
// output, provenance and honest failure reporting. Only web.read accepts a URL,
// and only one already present in the conversation or in a lookup result.

import { createExternalRegistry, EXTERNAL_TOOL_IDS, EXTERNAL_TOOL_META } from "../../../providers/external/index.js";
import { ExternalServiceError, clampInt } from "../../../providers/external/contract.js";

export const EXTERNAL_ASSISTANT_TOOL_IDS = Object.freeze([...EXTERNAL_TOOL_IDS]);

const STRING = { type: "string" };
const UNIPROT_PATTERN = "^[A-Za-z0-9][A-Za-z0-9-]{4,15}$";
const EMAIL = { type: "string", format: "email" };

const DEFINITIONS = Object.freeze([
  {
    id: "literature.search",
    description: "Search Europe PMC (public scientific literature) for papers matching a query. Returns real retrieved citation metadata (PMID, PMCID, DOI, title, authors, journal, year, citation count) and an abstract preview. Use for literature research, method comparison and evidence gathering. Never fabricate a citation; cite only the returned records.",
    parameters: {
      type: "object", additionalProperties: false, required: ["query"],
      properties: {
        query: { ...STRING, minLength: 2, maxLength: 2000, description: "Europe PMC search query, for example: 16S rRNA taxonomy AND machine learning" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum records to return (default 10)." },
        sort: { ...STRING, enum: ["relevance", "date", "cited"], description: "Result order. Prefer relevance; for recent papers add a range such as FIRST_PDATE:[2025-01-01 TO 2026-12-31] to the query, because date order ignores relevance." }
      }
    }
  },
  {
    id: "literature.get",
    description: "Retrieve one specific Europe PMC publication record by PMID, PMCID or DOI. Use after literature.search when a full record is needed for comparison.",
    parameters: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { ...STRING, minLength: 2, maxLength: 100, description: "PMID, PMCID or DOI." },
        source: { ...STRING, enum: ["MED", "PMC", "AGR", "PPR", "PAT", "HIR", "DOI", "CTI"], description: "Optional Europe PMC source code." }
      }
    }
  },
  {
    id: "protein.uniprot",
    description: "Retrieve a real UniProtKB protein record by accession: protein name, organism, gene, length, sequence, function notes, GO terms and curated features. Read-only public UniProt REST API call. Use for protein analysis instead of describing UniProt manually.",
    parameters: {
      type: "object", additionalProperties: false, required: ["accession"],
      properties: {
        accession: { ...STRING, minLength: 5, maxLength: 16, pattern: "^[A-Za-z0-9][A-Za-z0-9-]{4,15}$", description: "UniProt accession, for example P69905." }
      }
    }
  },
  {
    id: "protein.interpro",
    description: "Retrieve real precomputed InterPro entry matches for a UniProt protein accession, or the details of an InterPro entry (IPR accession). Read-only public InterPro API call. This is NOT an executed InterProScan job; state that distinction. Provide exactly one of accession or entry.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        accession: { ...STRING, minLength: 5, maxLength: 16, description: "UniProt accession to fetch precomputed matches for." },
        entry: { ...STRING, pattern: "^IPR[0-9]{6}$", description: "InterPro entry accession, for example IPR000001." }
      }
    }
  },
  {
    id: "structure.alphafold",
    description: "Retrieve real AlphaFold DB predicted structure metadata for a UniProt accession (confidence score, sequence length, model dates and structure download URLs). Read-only public AlphaFold DB API call. The predicted structure is a computational model, not experimental evidence.",
    parameters: {
      type: "object", additionalProperties: false, required: ["accession"],
      properties: {
        accession: { ...STRING, minLength: 5, maxLength: 16, pattern: "^[A-Za-z0-9][A-Za-z0-9-]{4,15}$", description: "UniProt accession, for example P69905." }
      }
    }
  },
  {
    id: "structure.pdb",
    description: "Retrieve real experimental 3D structures from the RCSB Protein Data Bank: method, resolution, bound components, release date and primary citation. Give exactly one of pdb_id (one entry), uniprot_accession (structures of one protein, best resolution first) or query (text search). Use for experimental structures; use structure.alphafold for predicted models.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        pdb_id: { ...STRING, pattern: "^[0-9][A-Za-z0-9]{3}$", description: "PDB ID, for example 1TUP." },
        uniprot_accession: { ...STRING, pattern: UNIPROT_PATTERN },
        query: { ...STRING, minLength: 3, maxLength: 200 },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "Default 5." }
      }
    }
  },
  {
    id: "pathway.reactome",
    description: "Retrieve real curated human pathways from Reactome. Give exactly one of uniprot_accession (pathways containing that human protein), query (pathway name search) or pathway_id (one pathway with its summary). Use for pathway questions. KEGG is not connected; say so if asked for KEGG.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        uniprot_accession: { ...STRING, pattern: UNIPROT_PATTERN },
        query: { ...STRING, minLength: 3, maxLength: 200 },
        pathway_id: { ...STRING, pattern: "^R-[A-Za-z]{3}-[0-9]{1,12}$" },
        limit: { type: "integer", minimum: 1, maximum: 60, description: "Default 20." }
      }
    }
  },
  {
    id: "gene.ensembl",
    description: "Retrieve a real human gene record from Ensembl by symbol: Ensembl ID, genome coordinates, assembly, biotype and canonical transcript. It does not return the NCBI Gene ID; for that number use ncbi.entrez with the gene database.",
    parameters: {
      type: "object", additionalProperties: false, required: ["symbol"],
      properties: { symbol: { ...STRING, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$", description: "Human gene symbol, for example TP53." } }
    }
  },
  {
    id: "variant.ensembl",
    description: "Retrieve a real human variant by dbSNP rs ID from Ensembl: location, alleles, protein change, ClinVar clinical significance and reported conditions. Use for ClinVar and dbSNP questions.",
    parameters: {
      type: "object", additionalProperties: false, required: ["rsid"],
      properties: { rsid: { ...STRING, pattern: "^[Rr][Ss][0-9]{1,15}$", description: "For example rs28934578." } }
    }
  },
  {
    id: "target.open_targets",
    description: "For one human gene, retrieve the real drugs and clinical candidates that act on it, with ChEMBL IDs and clinical stage, and its top associated diseases, from Open Targets. Use for questions such as which drugs target EGFR.",
    parameters: {
      type: "object", additionalProperties: false, required: ["gene"],
      properties: {
        gene: { ...STRING, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$", description: "Approved human gene symbol, for example EGFR." },
        limit: { type: "integer", minimum: 1, maximum: 60, description: "Maximum drugs, most advanced stage first. Default 40." }
      }
    }
  },
  {
    id: "drug.open_targets",
    description: "Retrieve one real drug record by name or ChEMBL ID from Open Targets: ChEMBL ID, mechanism, gene targets, clinical stage and indications. Use it whenever a ChEMBL ID is requested.",
    parameters: {
      type: "object", additionalProperties: false, required: ["drug"],
      properties: { drug: { ...STRING, minLength: 3, maxLength: 100, description: "Drug name or ChEMBL ID, for example gefitinib." } }
    }
  },
  {
    id: "ncbi.entrez",
    description: "Search real public NCBI Entrez databases (pubmed, nucleotide, protein, taxonomy, gene) and retrieve record summaries. Read-only E-utilities call. This does not submit a BLAST search; BLAST submission stays on the consent-gated 16S/BLAST page.",
    parameters: {
      type: "object", additionalProperties: false, required: ["database", "term"],
      properties: {
        database: { ...STRING, enum: ["pubmed", "nucleotide", "protein", "taxonomy", "gene"] },
        term: { ...STRING, minLength: 2, maxLength: 500 },
        retmax: { type: "integer", minimum: 1, maximum: 100 }
      }
    }
  },
  {
    id: "alignment.mafft",
    description: "Submit a multi-record FASTA to EMBL-EBI for a real MAFFT multiple sequence alignment. This transfers the FASTA to the external EMBL-EBI service. First call without confirm_external_transfer to obtain a disclosure; call again with confirm_external_transfer=true only after the user has clearly requested this external submission. Poll with alignment.mafft_status and retrieve with alignment.mafft_result.",
    parameters: {
      type: "object", additionalProperties: false, required: ["fasta_text"],
      properties: {
        fasta_text: { ...STRING, minLength: 20, maxLength: 262144, description: "Multi-record FASTA with at least two records." },
        stype: { ...STRING, enum: ["dna", "protein"], description: "Optional sequence type; auto-detected when omitted." },
        email: { ...EMAIL, maxLength: 200, description: "Optional contact email when the deployment has no default configured." },
        confirm_external_transfer: { type: "boolean", description: "Must be true to actually send the FASTA to EMBL-EBI." }
      }
    }
  },
  {
    id: "alignment.mafft_status",
    description: "Poll the status of an EMBL-EBI MAFFT job (PENDING, RUNNING, FINISHED, ERROR, NOT_FOUND).",
    parameters: {
      type: "object", additionalProperties: false, required: ["job_id"],
      properties: { job_id: { ...STRING, pattern: "^[A-Za-z0-9_-]{1,100}$" } }
    }
  },
  {
    id: "alignment.mafft_result",
    description: "Retrieve the finished alignment text of an EMBL-EBI MAFFT job. Call only after alignment.mafft_status reports FINISHED.",
    parameters: {
      type: "object", additionalProperties: false, required: ["job_id"],
      properties: {
        job_id: { ...STRING, pattern: "^[A-Za-z0-9_-]{1,100}$" },
        format: { ...STRING, enum: ["fa", "aln-fasta", "clustal", "phy"] }
      }
    }
  },
  {
    id: "web.search",
    description: "Search the web. Returns titles, addresses and short snippets. Use for general or current information that the scientific databases do not hold (software releases, documentation, protocols, news). Never put sequences or private data in the query. Open the best result with web.read before relying on it.",
    parameters: {
      type: "object", additionalProperties: false, required: ["query"],
      properties: {
        query: { ...STRING, minLength: 2, maxLength: 300 },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "Default 6." }
      }
    }
  },
  {
    id: "web.read",
    description: "Read the text of one public web page. The address must be one the researcher wrote or one returned by a lookup in this turn. Long pages come in parts: call again with start set to next_start.",
    parameters: {
      type: "object", additionalProperties: false, required: ["url"],
      properties: {
        url: { ...STRING, minLength: 10, maxLength: 2000 },
        start: { type: "integer", minimum: 0, maximum: 2000000, description: "Character to start from. Default 0." }
      }
    }
  }
]);

export function getExternalToolDefinitions() {
  return DEFINITIONS.map((definition) => ({
    type: "function",
    function: {
      name: definition.id,
      description: definition.description,
      parameters: definition.parameters
    }
  }));
}

// Strict schema validation for the subset of JSON Schema used above.
export function validateExternalToolArguments(toolId, args) {
  const definition = DEFINITIONS.find((item) => item.id === toolId);
  if (!definition) return { valid: false, error: "Unknown external tool." };
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { valid: false, error: "Tool arguments must be an object." };
  }
  const schema = definition.parameters;
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(schema.properties ?? {}, key)) {
      return { valid: false, error: `Unknown argument: ${key}.` };
    }
  }
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(args, key)) return { valid: false, error: `Missing required argument: ${key}.` };
  }
  for (const [key, value] of Object.entries(args)) {
    const rule = schema.properties[key] ?? {};
    if (value === undefined || value === null) return { valid: false, error: `Argument ${key} must not be null.` };
    if (rule.type === "string") {
      if (typeof value !== "string") return { valid: false, error: `Argument ${key} must be a string.` };
      if (typeof rule.minLength === "number" && value.length < rule.minLength) {
        return { valid: false, error: `Argument ${key} is too short.` };
      }
      if (typeof rule.maxLength === "number" && value.length > rule.maxLength) {
        return { valid: false, error: `Argument ${key} is too long.` };
      }
      if (Array.isArray(rule.enum) && !rule.enum.includes(value)) {
        return { valid: false, error: `Argument ${key} must be one of: ${rule.enum.join(", ")}.` };
      }
      if (typeof rule.pattern === "string" && !new RegExp(rule.pattern).test(value)) {
        return { valid: false, error: `Argument ${key} has an invalid format.` };
      }
      if (rule.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        return { valid: false, error: `Argument ${key} must be an email address.` };
      }
    } else if (rule.type === "integer") {
      if (!Number.isInteger(value)) return { valid: false, error: `Argument ${key} must be an integer.` };
      if (typeof rule.minimum === "number" && value < rule.minimum) return { valid: false, error: `Argument ${key} is below the minimum.` };
      if (typeof rule.maximum === "number" && value > rule.maximum) return { valid: false, error: `Argument ${key} is above the maximum.` };
    } else if (rule.type === "boolean") {
      if (typeof value !== "boolean") return { valid: false, error: `Argument ${key} must be a boolean.` };
    }
  }
  return { valid: true, error: null };
}

const MODEL_PREVIEW_LIMIT = 9000;

function boundedModelData(data) {
  const json = JSON.stringify(data);
  if (json.length <= MODEL_PREVIEW_LIMIT) return { data, truncated: false };
  return {
    data: {
      model_context_truncated: true,
      note: "The complete external result is retained in the researcher-facing result card and output; only this model-facing preview is bounded.",
      preview: json.slice(0, MODEL_PREVIEW_LIMIT - 200)
    },
    truncated: true
  };
}

function provenanceFor(toolId, service, data) {
  return {
    service,
    tool_id: toolId,
    destination: EXTERNAL_TOOL_META[toolId]?.destination ?? service,
    retrieval: data?.provenance ?? null,
    notice: "Retrieved from a public external scientific service. Values are provider-reported and not independently validated by this platform."
  };
}

const listed = (items, count = 6) => items.slice(0, count).join("; ") + (items.length > count ? "; …" : "");
const LOOKUP_CARDS = Object.freeze({
  "web.search": (data) => ({
    title: data.scope === "general web" ? "Web search" : "Wikipedia search",
    summary: `${data.results.length} result${data.results.length === 1 ? "" : "s"}. ` + (listed(data.results.map((item) => item.title), 4) || "Nothing found") + ".",
    links: data.results.map((item) => item.url).slice(0, 6)
  }),
  "web.read": (data) => ({
    title: "Web page read",
    summary: `${data.title} · characters ${data.start}–${data.end} of ${data.total_characters}.`,
    links: [data.url]
  }),
  "structure.pdb": (data) => ({
    title: "Experimental structures (PDB)",
    summary: `${data.total_matches} matching structure${data.total_matches === 1 ? "" : "s"}. ` + listed(data.structures.map((item) =>
      `${item.pdb_id}${item.resolution_angstrom === null ? "" : ` ${item.resolution_angstrom} Å`}${item.methods[0] ? ` ${item.methods[0].toLowerCase()}` : ""}`)) + ".",
    fields: Object.fromEntries(data.structures.map((item) => [item.pdb_id, item.title]))
  }),
  "pathway.reactome": (data) => ({
    title: "Reactome pathways",
    summary: `${data.total_matches} human pathway${data.total_matches === 1 ? "" : "s"} matched. ` + listed(data.pathways.map((item) => `${item.name} (${item.id})`), 4) + ".",
    fields: Object.fromEntries(data.pathways.slice(0, 12).map((item) => [item.id, item.name]))
  }),
  "gene.ensembl": (data) => ({
    title: "Ensembl gene record",
    summary: `${data.symbol} · ${data.ensembl_id} · chromosome ${data.chromosome}:${data.start}-${data.end} (${data.assembly}).`,
    fields: { symbol: data.symbol, ensembl_id: data.ensembl_id, description: data.description, biotype: data.biotype, strand: data.strand, canonical_transcript: data.canonical_transcript }
  }),
  "variant.ensembl": (data) => ({
    title: "Human variant record",
    summary: `${data.rsid} · ${data.location} (${data.assembly}) · ${data.clinical_significance.join(", ") || "no clinical significance reported"}.`,
    fields: { alleles: data.alleles, most_severe_consequence: data.most_severe_consequence, clinical_significance: data.clinical_significance.join(", ") || null, reported_conditions: data.phenotype_count }
  }),
  "target.open_targets": (data) => ({
    title: `Drugs targeting ${data.gene}`,
    summary: `${data.drug_count} drug or candidate record${data.drug_count === 1 ? "" : "s"}. ` + (listed(data.drugs.map((item) => `${item.name} (${item.chembl_id})`), 5) || "None reported") + ".",
    fields: Object.fromEntries(data.drugs.slice(0, 12).map((item) => [item.chembl_id, `${item.name}, ${item.max_stage}`]))
  }),
  "drug.open_targets": (data) => ({
    title: "Drug record",
    summary: `${data.name} · ${data.chembl_id} · highest stage ${data.max_stage}.`,
    fields: { chembl_id: data.chembl_id, type: data.type, max_stage: data.max_stage, mechanism: data.mechanisms[0]?.mechanism ?? null, indications: data.indication_count }
  })
});

function buildResultCard(toolId, data, service) {
  if (toolId === "literature.search" || toolId === "literature.get") {
    const items = toolId === "literature.search" ? (data.results ?? []) : (data.record ? [data.record] : []);
    const citations = items.map((item) => ({
      id: item.id, source: item.source, pmid: item.pmid, pmcid: item.pmcid, doi: item.doi,
      title: item.title, authors: item.authors, journal: item.journal, year: item.year, url: item.url
    }));
    return {
      kind: "literature",
      title: toolId === "literature.get" ? "Publication record" : "Literature search results",
      tool_id: toolId,
      service,
      status: items.length ? "ok" : "no_results",
      summary: toolId === "literature.get"
        ? (items[0] ? `Retrieved ${items[0].title || items[0].id} from Europe PMC.` : "No record returned.")
        : `${items.length} publication(s) returned from Europe PMC${Number.isFinite(data.total_matches) ? ` (${data.total_matches} total matches)` : ""}.`,
      total_matches: Number.isFinite(data.total_matches) ? data.total_matches : null,
      citations,
      provenance: { service, retrieved_at: data.provenance?.retrieved_at ?? null, source: data.provenance?.source ?? null }
    };
  }
  if (toolId === "protein.uniprot") {
    return {
      kind: "protein_record",
      title: "UniProt protein record",
      tool_id: toolId, service, status: "ok",
      summary: `${data.accession} · ${data.protein_name || "unnamed protein"}${data.organism ? ` · ${data.organism}` : ""}${Number.isFinite(data.length) ? ` · ${data.length} aa` : ""}.`,
      fields: {
        accession: data.accession, entry_name: data.entry_name, protein_name: data.protein_name,
        organism: data.organism, length: data.length,
        genes: (data.genes ?? []).map((g) => g.gene_name).filter(Boolean),
        go_term_count: (data.go_terms ?? []).length,
        feature_count: (data.features ?? []).length
      },
      provenance: { service, retrieved_at: data.provenance?.retrieved_at ?? null, url: data.provenance?.url ?? null }
    };
  }
  if (toolId === "protein.interpro") {
    const entries = data.entries ?? [];
    return {
      kind: "interpro_entries",
      title: data.entry ? "InterPro entry" : "InterPro precomputed matches",
      tool_id: toolId, service, status: "ok",
      summary: data.entry
        ? `${data.entry} · ${data.name || "InterPro entry"}.`
        : `${entries.length} InterPro entr${entries.length === 1 ? "y" : "ies"} retrieved for ${data.accession}${data.truncated ? " (more pages exist)" : ""}. Precomputed matches, not an executed scan.`,
      entries: entries.slice(0, 100).map((e) => ({
        accession: e.accession, name: e.name, type: e.type, source_database: e.source_database,
        matched_locations: (e.matched_locations ?? []).slice(0, 5)
      })),
      truncated: data.truncated === true,
      note: data.note ?? null,
      provenance: { service, retrieved_at: data.provenance?.retrieved_at ?? null, url: data.provenance?.url ?? null }
    };
  }
  if (toolId === "structure.alphafold") {
    return {
      kind: "structure",
      title: "AlphaFold predicted structure",
      tool_id: toolId, service, status: "ok",
      summary: `${data.entry_id || data.accession}${Number.isFinite(data.global_confidence_plddt) ? ` · mean pLDDT ${data.global_confidence_plddt}` : ""}${Number.isFinite(data.sequence_length) ? ` · ${data.sequence_length} aa` : ""}. Predicted computational model.`,
      fields: {
        entry_id: data.entry_id, organism: data.organism, gene: data.gene,
        sequence_length: data.sequence_length, global_confidence_plddt: data.global_confidence_plddt,
        model_created: data.model_created
      },
      links: [data.pdb_url, data.cif_url, data.pae_image_url].filter(Boolean),
      provenance: { service, retrieved_at: data.provenance?.retrieved_at ?? null, url: data.provenance?.url ?? null }
    };
  }
  const lookup = LOOKUP_CARDS[toolId];
  if (lookup) {
    const view = lookup(data);
    return {
      kind: "external", tool_id: toolId, service, status: "ok",
      links: [data.url ?? data.structures?.[0]?.url ?? data.pathways?.[0]?.url].filter(Boolean), ...view,
      provenance: { service, retrieved_at: data.provenance?.retrieved_at ?? null, url: data.provenance?.url ?? null }
    };
  }
  if (toolId === "ncbi.entrez") {
    return {
      kind: "entrez",
      title: "NCBI Entrez results",
      tool_id: toolId, service, status: "ok",
      summary: `${data.returned} record(s) returned from NCBI ${data.database}${Number.isFinite(data.total_matches) ? ` (${data.total_matches} total matches)` : ""}.`,
      database: data.database,
      total_matches: data.total_matches,
      summaries: (data.summaries ?? []).slice(0, 100),
      provenance: { service, retrieved_at: data.provenance?.retrieved_at ?? null, url: data.provenance?.url ?? null }
    };
  }
  if (toolId === "alignment.mafft") {
    if (data.consent_required) {
      return {
        kind: "consent_disclosure",
        title: "External transfer confirmation required",
        tool_id: toolId, service, status: "consent_required",
        summary: data.data_transferred,
        destination: data.destination,
        next_step: data.next_step,
        provenance: { service, retrieved_at: data.provenance?.retrieved_at ?? null }
      };
    }
    return {
      kind: "alignment_job",
      title: "EMBL-EBI MAFFT job submitted",
      tool_id: toolId, service, status: "ok",
      summary: `Job ${data.job_id} submitted to EMBL-EBI (${data.stype}). Poll with alignment.mafft_status.`,
      fields: { job_id: data.job_id, status: data.status, sequence_type: data.stype, destination: data.destination },
      provenance: { service, retrieved_at: data.provenance?.retrieved_at ?? null, url: data.provenance?.url ?? null }
    };
  }
  if (toolId === "alignment.mafft_status") {
    return {
      kind: "alignment_status", title: "EMBL-EBI MAFFT job status", tool_id: toolId, service,
      status: "ok", summary: `Job ${data.job_id}: ${data.status}.`,
      fields: { job_id: data.job_id, status: data.status },
      provenance: { service, retrieved_at: data.provenance?.retrieved_at ?? null }
    };
  }
  if (toolId === "alignment.mafft_result") {
    return {
      kind: "alignment_result", title: "MAFFT alignment result", tool_id: toolId, service,
      status: "ok",
      summary: `Retrieved alignment for job ${data.job_id} (${data.characters} characters${data.records ? `, ${data.records} records` : ""}).`,
      fields: { job_id: data.job_id, format: data.format, records: data.records, characters: data.characters },
      provenance: { service, retrieved_at: data.provenance?.retrieved_at ?? null, url: data.provenance?.url ?? null }
    };
  }
  return {
    kind: "external", title: `${service} result`, tool_id: toolId, service, status: "ok",
    summary: `${service} returned a result.`, provenance: provenanceFor(toolId, service, data)
  };
}

export async function executeExternalTool(name, args, deps = {}) {
  if (!EXTERNAL_ASSISTANT_TOOL_IDS.includes(name)) {
    return { ok: false, tool_id: name, error: { code: "unknown_tool", message: "Unknown external tool." } };
  }
  const validation = validateExternalToolArguments(name, args);
  if (!validation.valid) {
    return {
      ok: false, tool_id: name, execution_state: "rejected",
      error: { code: "invalid_arguments", message: validation.error }
    };
  }
  const env = deps.env ?? {};
  const registry = createExternalRegistry(env);
  const timeoutMs = clampInt(env?.EXTERNAL_HTTP_TIMEOUT_MS, { fallback: 15000, min: 1000, max: 30000 });
  const fetcher = typeof deps.fetch === "function" ? deps.fetch
    : (typeof env?.FETCH_IMPL === "function" ? env.FETCH_IMPL : globalThis.fetch);
  try {
    const response = await registry.execute(name, args, {
      fetch: fetcher,
      signal: deps.signal ?? null,
      knownUrls: deps.knownUrls,
      now: deps.now ?? (() => new Date()),
      timeoutMs
    });
    if (!response.ok) {
      return {
        ok: false, tool_id: name, execution_state: response.execution_state ?? "failed",
        error: response.error
      };
    }
    const service = response.service;
    const data = response.data;
    const bounded = boundedModelData(data);
    const card = buildResultCard(name, data, service);
    const artifacts = [];
    if (name === "alignment.mafft_result" && typeof data.alignment === "string"
        && data.alignment.length <= 400_000) {
      artifacts.push({
        name: "MAFFT alignment (FASTA)",
        filename: `mafft-${data.job_id}.fasta`,
        mime_type: "text/plain",
        encoding: "utf8",
        size: data.alignment.length,
        content: data.alignment
      });
    }
    if (name === "literature.search" || name === "literature.get") {
      const tsv = buildCitationsTsv(card.citations ?? []);
      if (tsv) {
        artifacts.push({
          name: "Retrieved citations (TSV)",
          filename: "europepmc-citations.tsv",
          mime_type: "text/tab-separated-values",
          encoding: "utf8",
          size: tsv.length,
          content: tsv
        });
      }
    }
    return {
      ok: true,
      tool_id: name,
      service,
      tool_version: "external-adapter-1.0.0",
      execution_location: "external",
      execution_state: data.consent_required ? "consent_required" : "completed",
      evidence: `external service response: ${service}`,
      output: { external: bounded.data, model_context_truncated: bounded.truncated },
      result_card: card,
      provenance: provenanceFor(name, service, data),
      limitations: [
        "Values are provider-reported from a public external service and were not independently validated by this platform.",
        ...(name === "protein.interpro" ? ["These are precomputed InterPro matches, not an executed InterProScan job."] : []),
        ...(name === "structure.alphafold" ? ["AlphaFold structures are predicted models, not experimental structures."] : []),
        ...(name === "literature.search" || name === "literature.get" ? ["Cite only returned identifiers; abstract previews may be incomplete."] : [])
      ],
      artifacts,
      links: card.kind === "literature" || name === "literature.get"
        ? []
        : []
    };
  } catch (error) {
    if (error instanceof ExternalServiceError) {
      return {
        ok: false, tool_id: name, service: error.service, execution_state: "failed",
        error: {
          code: error.code, message: error.message, status: error.status,
          retryable: error.retryable === true, service: error.service
        }
      };
    }
    return {
      ok: false, tool_id: name, execution_state: "failed",
      error: { code: "external_tool_failed", message: "The external tool could not complete the request." }
    };
  }
}

function buildCitationsTsv(citations) {
  if (!citations.length) return "";
  const columns = ["id", "source", "pmid", "pmcid", "doi", "title", "authors", "journal", "year"];
  const clean = (value) => String(value ?? "").replace(/[\t\r\n]+/g, " ").slice(0, 500);
  const rows = [columns.join("\t")];
  for (const item of citations.slice(0, 1000)) {
    rows.push(columns.map((column) => clean(item[column])).join("\t"));
  }
  return rows.join("\n");
}
