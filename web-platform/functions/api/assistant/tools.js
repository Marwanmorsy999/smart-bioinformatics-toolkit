// S Bio Assistant executable tool surface.
//
// Public chat combines allowlisted Worker-side local analyses, public
// read-only retrieval tools and browser-local workflow handoffs. The explicit
// NCBI BLAST submission action is intentionally not a model-selected tool:
// it lives in /api/assistant/workflows/16s/run and reuses the single-use,
// FASTA-hash-bound consent and audit path in the existing BLAST submit handler.
import { getTool, validateParams } from "../ai/registry.js";
import { getCatalogEntry } from "../../../providers/tools/registry.js";
import { parseProteinFasta } from "../protein/provider.js";
import { validateFasta } from "../../../public/js/fasta.js";
import { calculateStatistics } from "../../../public/js/statistics.js";
import { parseBlastTsv, analyzeBlast, toBlastCsv } from "../../../public/js/blast.js";
import { analyzeTaxonomy } from "../../../public/js/taxonomy.js";
import {
  PROTEIN_ASSISTANT_TOOL_IDS, executeProteinTool, getProteinToolDefinitions
} from "./protein-tools.js";
import {
  MICROBIOME_ASSISTANT_TOOL_IDS, executeMicrobiomeTool, getMicrobiomeToolDefinitions
} from "./microbiome-tools.js";
import {
  EXTERNAL_ASSISTANT_TOOL_IDS, executeExternalTool, getExternalToolDefinitions
} from "./external-tools.js";
import { minimizeSequenceStatsValidation, minimizeStatRecords } from "./_model-minimize.js";
import {
  buildSequenceProfileVisualization,
  buildBlastParseVisualization,
  buildTaxonomyVerdictVisualization,
  buildPhyloValidationVisualization
} from "./_visualizations.js";

export const ASSISTANT_TOOL_IDS = Object.freeze([
  "sequence-stats.validate",
  "sequence-stats.profile"
]);

// M7.25 chat surface extension: the remaining local, deterministic analysis
// tools. They reuse the exact browser-side pure functions (blast.js /
// taxonomy.js / fasta.js) in the Worker — the same parity rule as the
// sequence-stats tools — and perform no external egress. The catalog entries
// for blast-parse/taxonomy stay "disabled" for the local-python adapter path;
// executionMode() already reports these callable ids as worker_chat.
export const EXTENDED_ASSISTANT_TOOL_IDS = Object.freeze([
  "microbiome-16s.blast-parse",
  "microbiome-16s.taxonomy",
  "phylogenetics.validate"
]);

// Handoff tool calls prepare a browser-local transfer of the researcher's
// own input. The handoff itself never submits or uploads; explicit in-chat
// 16S and phylogenetics actions start their existing consent-bound Worker
// workflows only after a researcher click. Dedicated pages remain available.
export const HANDOFF_ASSISTANT_TOOL_IDS = Object.freeze([
  "workflow.16s-handoff",
  "workflow.phylo-handoff",
  "workflow.microbiome-handoff",
  "workflow.protein-handoff"
]);

// All catalogue entries are routable; this helper opens their existing page
// without implying that a scientific tool or remote workflow has run.
export const SITE_ASSISTANT_TOOL_IDS = Object.freeze(["site.open_tool"]);

// Read-only public scientific services (Europe PMC, UniProt, InterPro,
// AlphaFold DB, NCBI Entrez) plus explicit-consent EMBL-EBI MAFFT. These are
// public database retrievals that need no account; data-destination details
// are declared on every result. Re-exported from the external adapter layer.
export const PUBLIC_EXTERNAL_TOOL_IDS = EXTERNAL_ASSISTANT_TOOL_IDS;

// Public chat also parses a protein FASTA locally, parses BLAST TSV evidence,
// derives conservative taxonomy verdicts, validates phylogenetics input and
// prepares workflow handoffs. Accession lookups and stored-result readers
// remain outside the anonymous tool set.
export const PUBLIC_ASSISTANT_TOOL_IDS = Object.freeze([
  ...ASSISTANT_TOOL_IDS,
  ...EXTENDED_ASSISTANT_TOOL_IDS,
  ...HANDOFF_ASSISTANT_TOOL_IDS,
  "protein.validate",
  ...SITE_ASSISTANT_TOOL_IDS,
  ...PUBLIC_EXTERNAL_TOOL_IDS
]);

export const ASSISTANT_TOOL_SOURCE =
  "registry:sequence-stats (implementation: public/js/fasta.js, public/js/statistics.js)";

const EXTENDED_TOOL_SOURCE =
  "registry:WORKER_TOOLS + generated manifests (implementation: public/js/blast.js, public/js/taxonomy.js, public/js/fasta.js)";

// M7.13 extends the same allowlisted loop with read-mostly protein evidence
// tools; they are registered in the authoritative WORKER_TOOLS manifest.
export { PROTEIN_ASSISTANT_TOOL_IDS, getProteinToolDefinitions, executeProteinTool };
export { MICROBIOME_ASSISTANT_TOOL_IDS, getMicrobiomeToolDefinitions, executeMicrobiomeTool };

const MAX_FASTA_CHARS = 65536;
// Client-side artifacts (downloads) are bounded independently of the model
// evidence path. The ceiling is a transport guard, not a small product limit:
// larger scientific outputs are produced by the dedicated workflow pages and
// stored artifacts. CSV tables carry up to 5,000 rows per downloadable file.
const MAX_ARTIFACT_CHARS = 2 * 1024 * 1024;
const MAX_ARTIFACTS_PER_EVENT = 5;
const ARTIFACT_CSV_ROW_LIMIT = 5000;

function safeArtifactName(value, fallback) {
  const cleaned = typeof value === "string"
    ? value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80)
    : "";
  return cleaned || fallback;
}

function artifact(name, filename, mimeType, content) {
  const text = typeof content === "string" ? content : "";
  if (!text || text.length > MAX_ARTIFACT_CHARS) return null;
  return Object.freeze({
    name: String(name).slice(0, 120),
    filename: safeArtifactName(filename, "result.txt"),
    mime_type: String(mimeType).slice(0, 100),
    encoding: "utf8",
    size: text.length,
    content: text
  });
}

function artifactsList(...candidates) {
  return candidates.filter(Boolean).slice(0, MAX_ARTIFACTS_PER_EVENT);
}

function safeMessage(value, fallback) {
  return typeof value === "string" && value ? value.slice(0, 500) : fallback;
}

// Merge the declared params_schema (tool parameters) and input_schema (tool
// inputs) into one OpenAI function schema. No field or limit is invented.
function mergedParameters(tool) {
  const params = tool.params_schema ?? {};
  const inputs = tool.input_schema ?? {};
  return {
    type: "object",
    additionalProperties: false,
    required: [...new Set([...(params.required ?? []), ...(inputs.required ?? [])])],
    properties: { ...(params.properties ?? {}), ...(inputs.properties ?? {}) }
  };
}

// Handoff tool manifests. These ids are deliberately assistant-local: they
// describe a prepared browser-local transfer, never an execution. Parameter
// bounds mirror the registry FASTA transport limit so page behavior is
// unchanged when the payload arrives.
const HANDOFF_FASTA_PROPERTIES = {
  fasta_text: { type: "string", maxLength: MAX_FASTA_CHARS },
  filename: { type: "string", maxLength: 200 }
};
const HANDOFF_DEFINITIONS = Object.freeze([
  {
    id: "workflow.16s-handoff",
    description: "Prepare a 16S rRNA DNA FASTA and show a Run button in this chat. After the researcher clicks it, the app sends the FASTA to NCBI BLASTN, follows the search and brings the hits back here. This call itself contacts nobody.",
    parameters: {
      type: "object", additionalProperties: false, required: ["fasta_text"],
      properties: { ...HANDOFF_FASTA_PROPERTIES }
    }
  },
  {
    id: "workflow.phylo-handoff",
    description: "Prepare a homologous DNA FASTA (at least three valid, distinct records) and show a Run button in this chat. After the researcher clicks it, the app runs MAFFT and IQ-TREE on Galaxy Europe, follows the jobs and shows the tree here. This call itself uploads nothing.",
    parameters: {
      type: "object", additionalProperties: false, required: ["fasta_text"],
      properties: { ...HANDOFF_FASTA_PROPERTIES }
    }
  },
  {
    id: "workflow.microbiome-handoff",
    description: "Show the microbiome Run button in this chat. It uses the reads FASTQ, barcodes FASTQ and sample metadata TSV attached to this conversation, or the example dataset. After the researcher clicks it, the app runs every Galaxy step and shows the results here. This call itself starts nothing.",
    parameters: { type: "object", additionalProperties: false, properties: {} }
  },
  {
    id: "workflow.protein-handoff",
    description: "Prepare a protein FASTA and show an Annotate protein button in this chat. After the researcher clicks it, the app looks up published InterPro matches for the exact sequence and shows them here. This call only validates the amino-acid records.",
    parameters: {
      type: "object", additionalProperties: false, required: ["fasta_text"],
      properties: { ...HANDOFF_FASTA_PROPERTIES }
    }
  }
]);

export function getPublicAssistantToolDefinitions() {
  // The public chat surface is limited to transient, deterministic, browser-local
  // equivalent operations: sequence validation/statistics, protein FASTA
  // validation, BLAST TSV parsing, conservative taxonomy verdicts, phylogenetics
  // input validation and prepared workflow handoffs. It excludes protein
  // stored-result readers, microbiome run/result tools and every external
  // workflow operation.
  return getAssistantToolDefinitions()
    .filter((definition) => PUBLIC_ASSISTANT_TOOL_IDS.includes(definition?.function?.name))
    .map((definition) => {
      if (definition?.function?.name === "protein.validate") {
        const mode = definition.function.parameters?.properties?.mode;
        if (mode && typeof mode === "object") mode.enum = ["fasta"];
      }
      return definition;
    });
}

export function getAssistantToolDefinitions() {
  const definitions = [];
  for (const id of [...ASSISTANT_TOOL_IDS, ...EXTENDED_ASSISTANT_TOOL_IDS, ...PROTEIN_ASSISTANT_TOOL_IDS, ...MICROBIOME_ASSISTANT_TOOL_IDS]) {
    const tool = getTool(id);
    if (!tool) continue; // registry drift: never fabricate a definition
    const parameters = mergedParameters(tool);
    // The registry's dataset_id requirement belongs to persisted local-agent
    // jobs. Assistant tools run the same pure functions transiently in the
    // Worker and store no dataset, so inline FASTA/TSV is valid without a
    // fabricated dataset identifier.
    if ([...ASSISTANT_TOOL_IDS, ...EXTENDED_ASSISTANT_TOOL_IDS].includes(id)) {
      parameters.required = parameters.required.filter((field) => field !== "dataset_id");
    }
    definitions.push({
      type: "function",
      function: {
        name: tool.id,
        description: tool.description,
        parameters
      }
    });
  }
  for (const handoff of HANDOFF_DEFINITIONS) {
    definitions.push({
      type: "function",
      function: {
        name: handoff.id,
        description: handoff.description,
        parameters: handoff.parameters
      }
    });
  }
  for (const id of SITE_ASSISTANT_TOOL_IDS) {
    const tool = getTool(id);
    if (!tool) continue;
    definitions.push({
      type: "function",
      function: { name: tool.id, description: tool.description, parameters: mergedParameters(tool) }
    });
  }
  for (const definition of getExternalToolDefinitions()) definitions.push(definition);
  return definitions;
}

// validateParams() covers params_schema only; input_schema is checked here
// with the same strict, JSON-Schema-subset semantics.
function validateToolInput(tool, args) {
  const schema = tool.input_schema ?? {};
  // sequence_type lives in params_schema; both schemas form one function call.
  const allowed = { ...(tool.params_schema?.properties ?? {}), ...(schema.properties ?? {}) };
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(allowed, key)) return { valid: false, error: `Unsupported input: ${key}` };
  }
  for (const key of schema.required ?? []) {
    // Inline FASTA/TSV chat calls are transient computations, not dataset jobs.
    // "dataset_id" and "filename" describe persisted workspace datasets, not
    // the computation itself, so they are optional only for this assistant
    // allowlist; every other manifest requirement remains enforced.
    const inlineTransient = [...ASSISTANT_TOOL_IDS, ...EXTENDED_ASSISTANT_TOOL_IDS].includes(tool.id)
      && (typeof args.fasta_text === "string" || typeof args.tsv_text === "string");
    if (inlineTransient && (key === "dataset_id" || key === "filename")) continue;
    if (!Object.hasOwn(args, key)) return { valid: false, error: "Missing required input: " + key };
  }
  for (const [key, value] of Object.entries(args)) {
    const rule = allowed[key] ?? {};
    if (rule.type === "string" && typeof value !== "string") {
      return { valid: false, error: `${key} must be a string.` };
    }
    if (typeof rule.maxLength === "number" && typeof value === "string" && value.length > rule.maxLength) {
      return { valid: false, error: `${key} exceeds the declared ${rule.maxLength} character limit.` };
    }
  }
  return { valid: true, error: null };
}

function refusal(toolId) {
  const known = typeof toolId === "string" && Boolean(getTool(toolId));
  return {
    ok: false,
    tool_id: typeof toolId === "string" ? toolId.slice(0, 120) : null,
    error: {
      code: known ? "tool_not_executable_from_chat" : "unknown_tool",
      message: known
        ? "This capability is not executable from chat. External operations such as NCBI BLASTN require the existing plan approval and single-use consent flow; this gateway never auto-executes them."
        : "Unknown tool. No function was executed."
    }
  };
}

function resultCard(tool, validation, statistics) {
  const card = {
    title: tool.name,
    tool_id: tool.id,
    status: validation.file_valid ? "valid" : "invalid",
    summary: `${validation.valid_records} of ${validation.total_records} record(s) valid; ${validation.invalid_records} invalid.`,
    counts: {
      total_records: validation.total_records,
      valid_records: validation.valid_records,
      invalid_records: validation.invalid_records,
      file_valid: validation.file_valid
    },
    limitations: [...(tool.limitations ?? [])],
    evidence: "actual tool output",
    execution_location: "worker"
  };
  if (statistics) {
    card.statistics = statistics.summary;
    // D5 model-facing: bounded scalars only; raw `sequence` is never returned.
    card.records = minimizeStatRecords(statistics.records);
    card.visualization = buildSequenceProfileVisualization(statistics);
  }
  return card;
}

// ------------------------------------------------------------ extended tools

function csvEscape(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[,\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function recordsCsv(records, columns) {
  const rows = (Array.isArray(records) ? records : []).slice(0, ARTIFACT_CSV_ROW_LIMIT)
    .map((record) => columns.map((column) => csvEscape(
      typeof record?.[column] === "number" || typeof record?.[column] === "string"
        ? record[column] : ""
    )).join(","));
  return [columns.join(","), ...rows].join("\r\n");
}

// Highest bit score wins, then lowest E-value, then highest identity.
function bestHitPerQuery(rows) {
  const best = new Map();
  const better = (a, b) => (b.bitscore ?? -Infinity) - (a.bitscore ?? -Infinity)
    || (a.evalue ?? Infinity) - (b.evalue ?? Infinity) || b.pident - a.pident;
  for (const row of rows) {
    if (!Number.isFinite(row?.pident) || !row.qseqid) continue;
    const current = best.get(row.qseqid);
    if (!current || better(row, current) < 0) best.set(row.qseqid, row);
  }
  return [...best].map(([query, row]) => ({
    query: String(query).slice(0, 80),
    subject: String(row.sseqid ?? row.sacc ?? "").slice(0, 100),
    scientific_name: typeof row.sscinames === "string" && row.sscinames ? row.sscinames.slice(0, 120) : null,
    identity: row.pident,
    evalue: Number.isFinite(row.evalue) ? row.evalue : null,
    bitscore: Number.isFinite(row.bitscore) ? row.bitscore : null
  }));
}

function executeBlastParseTool(args, deps = {}) {
  const parse = typeof deps.parseBlastTsv === "function" ? deps.parseBlastTsv : parseBlastTsv;
  const analyze = typeof deps.analyzeBlast === "function" ? deps.analyzeBlast : analyzeBlast;
  const analyzed = analyze(parse(args.tsv_text, args.schema ?? "auto"), {
    min_identity: args.min_identity,
    min_query_coverage: args.min_query_coverage
  });
  if (!analyzed || typeof analyzed !== "object") {
    return { ok: false, tool_id: "microbiome-16s.blast-parse", error: { code: "tool_execution_failed", message: "The parser returned no report." } };
  }
  const rows = Array.isArray(analyzed.rows) ? analyzed.rows : [];
  const validRows = rows.filter((row) => row?.valid === true);
  const passingRows = rows.filter((row) => row?.pass_all === true);
  const summary = analyzed.summary ?? {};
  const bestHits = bestHitPerQuery(validRows).slice(0, 20);
  const bestHitText = bestHits.slice(0, 5)
    .map((hit) => `${hit.query} → ${hit.scientific_name ? `${hit.scientific_name} (${hit.subject})` : hit.subject}, ${hit.identity}%`).join("; ");
  const tool = getTool("microbiome-16s.blast-parse");
  return {
    ok: true,
    tool_id: "microbiome-16s.blast-parse",
    execution_location: "worker",
    evidence: "actual tool output",
    limitations: [...(tool?.limitations ?? [])],
    source: EXTENDED_TOOL_SOURCE,
    output: {
      schema: analyzed.schema ?? null,
      summary: {
        total_rows: rows.length,
        parsed_rows: validRows.length,
        malformed_rows: Number.isFinite(summary.malformed_rows) ? summary.malformed_rows : 0,
        unique_queries: Number.isFinite(summary.unique_queries) ? summary.unique_queries : 0,
        queries_with_no_hits: Number.isFinite(summary.queries_with_no_hits) ? summary.queries_with_no_hits : (Array.isArray(analyzed.no_hit_queries) ? analyzed.no_hit_queries.length : 0),
        rows_passing_thresholds: passingRows.length
      },
      no_hit_queries: (Array.isArray(analyzed.no_hit_queries) ? analyzed.no_hit_queries : []).slice(0, 20).map((value) => String(value).slice(0, 80)),
      best_hit_per_query: bestHits
    },
    result_card: {
      kind: "blast_parse",
      title: "BLAST TSV parsed",
      tool_id: "microbiome-16s.blast-parse",
      status: validRows.length ? "valid" : "invalid",
      summary: `${validRows.length} of ${rows.length} TSV rows parsed; ${Number.isFinite(summary.unique_queries) ? summary.unique_queries : 0} unique query record(s); ${Number.isFinite(summary.malformed_rows) ? summary.malformed_rows : 0} malformed row(s) excluded; ${passingRows.length} row(s) pass the declared thresholds.`
        + (bestHitText ? ` Best hits: ${bestHitText}${bestHits.length > 5 ? "; and more in the CSV" : ""}.` : ""),
      counts: {
        total_rows: rows.length,
        parsed_rows: validRows.length,
        passing_rows: passingRows.length,
        unique_queries: Number.isFinite(summary.unique_queries) ? summary.unique_queries : 0
      },
      limitations: [...(tool?.limitations ?? [])],
      evidence: "actual tool output",
      execution_location: "worker",
      visualization: buildBlastParseVisualization(analyzed)
    },
    artifacts: artifactsList(
      artifact("Parsed BLAST hits (CSV)", (args.filename ?? "blast") + "-parsed-hits.csv", "text/csv", toBlastCsv(validRows.slice(0, ARTIFACT_CSV_ROW_LIMIT)))
    ),
    links: [{ label: "Open the BLAST analyzer", href: "blast.html", kind: "tool_page" }]
  };
}

function executeTaxonomyTool(args, deps = {}) {
  const parse = typeof deps.parseBlastTsv === "function" ? deps.parseBlastTsv : parseBlastTsv;
  const analyze = typeof deps.analyzeBlast === "function" ? deps.analyzeBlast : analyzeBlast;
  const verdict = typeof deps.analyzeTaxonomy === "function" ? deps.analyzeTaxonomy : analyzeTaxonomy;
  const analyzed = analyze(parse(args.tsv_text, args.schema ?? "auto"), {
    min_identity: args.min_identity,
    min_query_coverage: args.min_query_coverage,
    queryLengths: args.query_lengths ?? {}
  });
  const taxonomy = verdict(analyzed, null, {
    top_n: args.top_n,
    min_consensus: args.min_consensus,
    species_threshold: args.species_threshold
  });
  if (!taxonomy || typeof taxonomy !== "object") {
    return { ok: false, tool_id: "microbiome-16s.taxonomy", error: { code: "tool_execution_failed", message: "The taxonomy analyzer returned no report." } };
  }
  const tool = getTool("microbiome-16s.taxonomy");
  const sourceRows = Array.isArray(analyzed.rows) ? analyzed.rows : [];
  const bestRows = new Map();
  for (const row of sourceRows) {
    if (!row || row.valid !== true || row.pass_all !== true || typeof row.qseqid !== "string") continue;
    const previous = bestRows.get(row.qseqid);
    if (!previous || (Number.isFinite(row.rank) && (!Number.isFinite(previous.rank) || row.rank < previous.rank))) {
      bestRows.set(row.qseqid, row);
    }
  }
  const bestHits = [...bestRows.entries()].slice(0, 20).map(([query, row]) => ({
    accession: String(row.sacc ?? row.sseqid ?? "").slice(0, 100),
    ncbi_taxids: typeof row.staxids === "string" ? row.staxids.slice(0, 160) : null,
    ncbi_scientific_names: typeof row.sscinames === "string" ? row.sscinames.slice(0, 200) : null,
    identity_percent: Number.isFinite(row.pident) ? row.pident : null,
    query_coverage_percent: Number.isFinite(row.query_coverage) ? row.query_coverage : null,
    evalue: Number.isFinite(row.evalue) ? row.evalue : null,
    bitscore: Number.isFinite(row.bitscore) ? row.bitscore : null
  }));
  const verdictCounts = taxonomy.verdict_counts ?? {};
  const verdictText = Object.entries(verdictCounts)
    .filter(([, count]) => Number.isFinite(count))
    .map(([name, count]) => `${name}: ${count}`).join(", ") || "no verdicts";
  const verdictRows = Object.entries(taxonomy.per_query ?? {}).slice(0, ARTIFACT_CSV_ROW_LIMIT)
    .map(([queryId, entry]) => ({
      query_id: queryId,
      verdict: entry?.verdict?.status ?? "",
      reported_rank: entry?.verdict?.reported_rank ?? "",
      reported_taxon: entry?.verdict?.reported_taxon ?? "",
      candidate_count: entry?.candidate_count ?? 0,
      passing_hit_count: entry?.passing_hit_count ?? 0
    }));
  const verdictTsv = [
    "query_id\tverdict\treported_rank\treported_taxon\tcandidate_count\tpassing_hit_count",
    ...verdictRows.map((row) => [row.query_id, row.verdict, row.reported_rank, row.reported_taxon, row.candidate_count, row.passing_hit_count].join("\t"))
  ].join("\n");
  return {
    ok: true,
    tool_id: "microbiome-16s.taxonomy",
    execution_location: "worker",
    evidence: "actual tool output",
    limitations: [
      ...(tool?.limitations ?? []),
      "Public chat does not load a local taxonomy lineage map or perform a network taxonomy lookup; NCBI-reported names remain hit annotations, not verified taxonomic consensus."
    ],
    source: EXTENDED_TOOL_SOURCE,
    output: {
      summary: taxonomy.summary ?? {},
      ncbi_reported_best_hits: bestHits,
      taxonomy_mapping: {
        loaded: false,
        note: "No taxonomy lineage map is loaded in public chat. The NCBI-reported accession, taxid and scientific-name fields are preserved as BLAST evidence; a consensus verdict remains unresolved without a lineage map."
      },
      verdict_counts: verdictCounts,
      flags: (Array.isArray(taxonomy.flags) ? taxonomy.flags : []).slice(0, 8),
      per_query: Object.entries(taxonomy.per_query ?? {}).slice(0, 20).map(([queryId, entry]) => ({
        query: String(queryId).slice(0, 80),
        status: entry?.verdict?.status ?? null,
        reported_rank: entry?.verdict?.reported_rank ?? null,
        reported_taxon: entry?.verdict?.reported_taxon ? String(entry.verdict.reported_taxon).slice(0, 120) : null,
        candidate_count: Number.isFinite(entry?.candidate_count) ? entry.candidate_count : null,
        reasons: (Array.isArray(entry?.verdict?.reasons) ? entry.verdict.reasons : []).slice(0, 3).map((reason) => String(reason).slice(0, 160))
      }))
    },
    result_card: {
      kind: "taxonomy_verdicts",
      title: "NCBI 16S BLAST evidence and taxonomy screening",
      tool_id: "microbiome-16s.taxonomy",
      fields: {
        "Best NCBI hits": bestHits.slice(0, 5).map((hit) =>
          [hit.accession, hit.ncbi_scientific_names].filter(Boolean).join(" · ") || hit.query),
        "Identity percent": bestHits.slice(0, 5).map((hit) => hit.identity_percent).filter(Number.isFinite),
        "Query coverage percent": bestHits.slice(0, 5).map((hit) => hit.query_coverage_percent).filter(Number.isFinite),
        "E-value": bestHits.slice(0, 5).map((hit) => hit.evalue).filter(Number.isFinite),
        "Bit score": bestHits.slice(0, 5).map((hit) => hit.bitscore).filter(Number.isFinite)
      },
      note: "No public-chat taxonomy lineage map is loaded. NCBI-reported names and taxids are annotations on BLAST hits, not verified lineage consensus; the taxonomic verdict remains unresolved without that map.",
      status: Object.keys(taxonomy.per_query ?? {}).length ? "valid" : "invalid",
      summary: `${taxonomy.summary?.total_queries ?? 0} query record(s) screened from the parsed BLAST evidence. Verdicts — ${verdictText}.`,
      counts: {
        total_queries: Number.isFinite(taxonomy.summary?.total_queries) ? taxonomy.summary.total_queries : null,
        queries_with_hits: Number.isFinite(taxonomy.summary?.queries_with_hits) ? taxonomy.summary.queries_with_hits : null,
        queries_without_hits: Number.isFinite(taxonomy.summary?.queries_without_hits) ? taxonomy.summary.queries_without_hits : null
      },
      limitations: [...(tool?.limitations ?? [])],
      evidence: "actual tool output",
      execution_location: "worker",
      visualization: buildTaxonomyVerdictVisualization(taxonomy)
    },
    artifacts: artifactsList(
      artifact("Per-query verdicts (TSV)", (args.filename ?? "blast") + "-taxonomy-verdicts.tsv", "text/tab-separated-values", verdictTsv.length > MAX_ARTIFACT_CHARS ? "" : verdictTsv)
    ),
    links: [{ label: "Open the taxonomy analyzer", href: "taxonomy.html", kind: "tool_page" }]
  };
}

function executePhyloValidateTool(args, deps = {}) {
  const validate = typeof deps.validateFasta === "function" ? deps.validateFasta : validateFasta;
  const validation = validate(args.fasta_text, "dna");
  if (!validation || typeof validation !== "object") {
    return { ok: false, tool_id: "phylogenetics.validate", error: { code: "tool_execution_failed", message: "The validator returned no report." } };
  }
  const tool = getTool("phylogenetics.validate");
  const validRecords = validation.valid_records ?? 0;
  const ready = validRecords >= 3;
  return {
    ok: true,
    tool_id: "phylogenetics.validate",
    execution_location: "worker",
    evidence: "actual tool output",
    limitations: [...(tool?.limitations ?? [])],
    source: EXTENDED_TOOL_SOURCE,
    output: { validation: minimizeSequenceStatsValidation(validation) },
    result_card: {
      title: "Phylogenetics input validated",
      tool_id: "phylogenetics.validate",
      status: validation.file_valid ? "valid" : "invalid",
      summary: `${validRecords} of ${validation.total_records} DNA record(s) valid. ${ready ? "The input is structurally ready for alignment and a tree." : "Alignment needs at least three valid homologous records; this input has " + validRecords + "."}`,
      counts: {
        total_records: validation.total_records,
        valid_records: validRecords,
        invalid_records: validation.invalid_records,
        alignment_ready: ready
      },
      limitations: [...(tool?.limitations ?? [])],
      evidence: "actual tool output",
      execution_location: "worker",
      visualization: buildPhyloValidationVisualization(validation)
    },
    artifacts: [],
    links: [
      { label: "Open the phylogenetics workflow", href: "phylo.html", kind: "workflow_page" },
      { label: "Open the FASTA validator", href: "tools.html#tools", kind: "tool_page" }
    ]
  };
}

// ------------------------------------------------------------ handoff tools

function executeHandoffTool(name, args, deps = {}) {
  const targets = {
    "workflow.16s-handoff": {
      page: "16s.html",
      label: "Open 16S identification with this sequence",
      storage_key: "sbt-assistant-handoff-16s",
      destination: "NCBI BLASTN — explicit in-chat transfer action; 16S page remains a fallback",
      minimum_records: 1
    },
    "workflow.phylo-handoff": {
      page: "phylo.html",
      label: "Open phylogenetics with this alignment input",
      storage_key: "sbt-assistant-handoff-phylo",
      destination: "Galaxy Europe MAFFT alignment and IQ-TREE inference — explicit in-chat transfer consent; the phylogenetics page remains available as a fallback",
      minimum_records: 3
    },
    "workflow.microbiome-handoff": {
      page: "microbiome.html",
      label: "Open the microbiome workflow page",
      storage_key: null,
      destination: "Galaxy 16S workflow — started by the Run button in this chat",
      minimum_records: 0
    },
    "workflow.protein-handoff": {
      page: "protein.html",
      label: "Open protein annotation with this sequence",
      storage_key: "sbt-assistant-handoff-protein",
      destination: "UniProt / InterPro reference annotation — started with Annotate protein in this chat; InterProScan execution remains a separate explicit route on the Protein page",
      minimum_records: 1
    }
  };
  const target = targets[name];
  if (!target) return refusal(name);
  if (name === "workflow.microbiome-handoff") {
    return {
      ok: true,
      tool_id: name,
      execution_location: "prepared handoff",
      evidence: "prepared handoff; no job was submitted",
      limitations: ["No job starts until the researcher selects Run in this chat."],
      source: EXTENDED_TOOL_SOURCE,
      output: { page: target.page },
      result_card: {
        title: "Microbiome analysis",
        tool_id: name,
        status: "prepared",
        summary: "Attach your reads, barcodes and sample metadata here, or use the example dataset, then select Run. The assistant runs every step and shows the results in this chat.",
        counts: {},
        limitations: ["No job starts until the researcher selects Run in this chat."],
        evidence: "prepared handoff; no job was submitted",
        execution_location: "prepared handoff"
      },
      handoff: { page: target.page, label: target.label, storage_key: null, payload: null, records: 0, destination: target.destination },
      artifacts: [],
      links: [{ label: target.label, href: target.page, kind: "workflow_page" }]
    };
  }
  const fasta = typeof args?.fasta_text === "string" ? args.fasta_text : "";
  if (!fasta.trim()) {
    return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: "fasta_text is required for this handoff." } };
  }
  if (fasta.length > MAX_FASTA_CHARS) {
    return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: `fasta_text exceeds the declared ${MAX_FASTA_CHARS} character limit.` } };
  }
  let validation = null;
  let proteinValidation = null;
  try {
    if (name === "workflow.protein-handoff") {
      proteinValidation = parseProteinFasta(fasta);
      if (!proteinValidation?.valid) {
        return { ok: false, tool_id: name, error: {
          code: "invalid_arguments",
          message: "The Worker could not validate this protein FASTA. " + (proteinValidation?.errors ?? []).slice(0, 4).join(" ")
        } };
      }
    } else {
      const validate = typeof deps.validateFasta === "function" ? deps.validateFasta : validateFasta;
      validation = validate(fasta, "dna");
    }
  } catch (error) {
    return { ok: false, tool_id: name, error: { code: "tool_execution_failed", message: safeMessage(error?.message, "The input could not be validated for handoff.") } };
  }
  const validRecords = name === "workflow.protein-handoff"
    ? (proteinValidation?.records?.length ?? 0) : (validation?.valid_records ?? 0);
  const invalidRecords = name === "workflow.protein-handoff" ? 0 : (validation?.invalid_records ?? 0);
  if (!validRecords) {
    return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: name === "workflow.protein-handoff"
      ? "The protein FASTA contains no valid records, so no handoff was prepared."
      : "The FASTA contains no valid DNA record, so no handoff was prepared." } };
  }
  const distinctSequences = name === "workflow.phylo-handoff"
    ? new Set((Array.isArray(validation?.records) ? validation.records : [])
      .filter((record) => record?.valid === true)
      .map((record) => String(record.sequence ?? "").replace(/\s+/g, "").toUpperCase())
      .filter(Boolean)).size
    : validRecords;
  const ready = validRecords >= target.minimum_records
    && (name !== "workflow.phylo-handoff" || distinctSequences >= target.minimum_records);
  const readinessWarning = name === "workflow.phylo-handoff"
    ? `Galaxy phylogenetics needs at least ${target.minimum_records} valid, distinct DNA sequences; this input has ${validRecords} valid record(s) and ${distinctSequences} distinct sequence(s).`
    : `This analysis needs at least ${target.minimum_records} valid records; this input has ${validRecords}.`;
  const sequenceLabel = name === "workflow.protein-handoff" ? "protein" : "DNA";
  const filename = safeArtifactName(args?.filename, name === "workflow.16s-handoff" ? "handoff-16s.fasta"
    : name === "workflow.protein-handoff" ? "handoff-protein.fasta" : "handoff-phylo.fasta");
  const readySummary = name === "workflow.16s-handoff"
    ? "No sequence has been sent. Click the explicit in-chat 'Send FASTA to NCBI & run BLASTN' action below only when you intend to transfer it; the 16S page remains a fallback."
    : name === "workflow.phylo-handoff"
      ? "No sequence has been sent. Click the in-chat 'Send FASTA to Galaxy & run MAFFT + IQ-TREE' action below only when you intend to transfer it. The phylogenetics page remains a fallback."
      : "No sequence has been sent. Select Annotate protein below to look up published InterPro matches; the result appears in this chat.";
  const handoffSummary = `${validRecords} valid ${sequenceLabel} record(s) validated and staged for ${target.page}. ${ready ? readySummary : readinessWarning} No byte has left the platform; the destination is ${target.destination}.`;
  return {
    ok: true,
    tool_id: name,
    execution_location: "prepared handoff",
    evidence: "prepared handoff; no job was submitted",
    limitations: [
      ready
        ? (name === "workflow.16s-handoff"
          ? "No sequence has been sent. NCBI BLASTN starts only after the researcher explicitly clicks the in-chat transfer action."
          : name === "workflow.phylo-handoff"
            ? "No sequence has been sent. Galaxy MAFFT and IQ-TREE start only after the researcher explicitly clicks the in-chat transfer action."
            : "Nothing is looked up until the researcher selects Annotate protein in this chat.")
        : readinessWarning,
      "The payload stays in this browser's local storage until you run or clear it."
    ],
    source: EXTENDED_TOOL_SOURCE,
    output: { page: target.page, valid_records: validRecords },
    result_card: {
      title: ready ? "Handoff prepared" : "Handoff prepared with warnings",
      tool_id: name,
      status: ready ? "prepared" : "prepared_with_warnings",
      summary: handoffSummary,
      counts: { valid_records: validRecords, distinct_sequences: distinctSequences, invalid_records: invalidRecords, minimum_records: target.minimum_records },
      limitations: [name === "workflow.16s-handoff"
        ? "NCBI submission requires the explicit in-chat transfer action; this handoff itself does not submit a job."
        : name === "workflow.phylo-handoff"
          ? "Galaxy submission requires the explicit in-chat Run action; this handoff itself does not submit a job."
          : "The annotation needs the explicit in-chat Annotate protein action; this handoff itself does not submit a job."],
      evidence: "prepared handoff; no job was submitted",
      execution_location: "prepared handoff"
    },
    handoff: {
      page: target.page,
      label: target.label,
      storage_key: target.storage_key,
      destination: target.destination,
      records: name === "workflow.phylo-handoff" ? distinctSequences : validRecords,
      filename,
      payload: { filename, fasta_text: fasta }
    },
    artifacts: [],
    links: [{ label: target.label, href: target.page, kind: "workflow_page" }]
  };
}

/**
 * Execute one allowlisted tool with real, already-validated inputs.
 * `deps` is injectable only for offline tests; production uses the shipped
 * pure functions. No arbitrary function name can reach this code path.
 */
const SITE_PAGE_ALIASES = Object.freeze(Object.assign(Object.create(null), {
  "16s": "16s-rrna-identification", "phylo": "phylogenetics.workflow", "phylogenetics": "phylogenetics.workflow",
  "tree": "phylogenetics.workflow", "microbiome": "microbiome.run", "protein": "protein.annotate",
  "fasta": "sequence-stats.profile", "history": "protein.get_result"
}));

function executeSiteRouteTool(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, tool_id: "site.open_tool", error: { code: "invalid_arguments", message: "A registered tool_id is required." } };
  }
  const params = validateParams("site.open_tool", args);
  if (!params.valid) return { ok: false, tool_id: "site.open_tool", error: { code: "invalid_arguments", message: params.error } };
  const id = typeof args.tool_id === "string" ? args.tool_id.trim() : "";
  if (!id || id === "site.open_tool") {
    return { ok: false, tool_id: "site.open_tool", error: { code: "invalid_arguments", message: "Choose a registered scientific tool or workflow." } };
  }
  const entry = getCatalogEntry(id) ?? getCatalogEntry(SITE_PAGE_ALIASES[id.toLowerCase().replace(/\.html$/, "").replace(/[\s_-]+/g, " ")]);
  if (!entry) return { ok: false, tool_id: "site.open_tool", error: { code: "unknown_tool", message: "That capability is not in the live site catalogue. Page names accepted: " + Object.keys(SITE_PAGE_ALIASES).join(", ") + "." } };
  if (entry.available !== true) {
    return { ok: false, tool_id: "site.open_tool", error: { code: "capability_unavailable", message: "This capability is currently marked unavailable in the site catalogue. No operation was started." } };
  }
  const href = typeof entry.entry_point?.href === "string" ? entry.entry_point.href : "";
  if (!/^[a-z0-9][a-z0-9./#_-]{0,159}$/i.test(href) || href.includes("..") || href.includes(":")) {
    return { ok: false, tool_id: "site.open_tool", error: { code: "route_unavailable", message: "The catalogue does not provide a safe same-origin page for this capability." } };
  }
  const label = typeof entry.entry_point?.label === "string" && entry.entry_point.label ? entry.entry_point.label.slice(0, 100) : "Open " + id;
  const external = Array.isArray(entry.external_destinations) ? entry.external_destinations.filter(x => typeof x === "string").slice(0, 2).join("; ") : "";
  return {
    ok: true, tool_id: "site.open_tool", execution_location: "prepared handoff",
    evidence: "site capability route; no scientific tool was executed",
    result_card: {
      title: entry.scientific_purpose || entry.id, tool_id: "site.open_tool", status: "prepared",
      summary: label + ". This is a navigation handoff only; the destination page owns input validation, execution, approval and any required consent."
        + (external ? " External destination declared by the registry: " + external : ""),
      evidence: "site capability route; no scientific tool was executed", execution_location: "prepared handoff"
    },
    links: [{ label, href, kind: entry.kind === "workflow" ? "workflow_page" : "tool_page" }]
  };
}

function validateChatBlastTsvInput(name, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return "BLAST analysis arguments must be an object.";
  }
  const allowed = name === "microbiome-16s.blast-parse"
    ? new Set(["tsv_text", "schema", "filename", "min_identity", "min_query_coverage"])
    : new Set(["tsv_text", "schema", "min_identity", "min_query_coverage", "top_n", "min_consensus", "species_threshold", "query_lengths"]);
  if (Object.keys(args).some((key) => !allowed.has(key))) {
    return "The chat BLAST parser received an unsupported argument.";
  }
  if (typeof args.tsv_text !== "string" || !args.tsv_text.trim()) {
    return "tsv_text is required for chat-side BLAST analysis.";
  }
  if (args.tsv_text.length > 65536) {
    return "The retrieved BLAST TSV exceeds the 65,536-character chat analysis limit.";
  }
  const schema = args.schema ?? "auto";
  if (!["auto", "standard", "extended", "blastn_local_v1"].includes(schema)) {
    return "schema must be auto, standard, extended or blastn_local_v1.";
  }
  const ranges = {
    min_identity: [0, 100],
    min_query_coverage: [0, 100],
    min_consensus: [0, 1],
    species_threshold: [0, 100]
  };
  for (const [key, [minimum, maximum]] of Object.entries(ranges)) {
    if (args[key] !== undefined
        && (!Number.isFinite(args[key]) || args[key] < minimum || args[key] > maximum)) {
      return key + " must be between " + minimum + " and " + maximum + ".";
    }
  }
  if (args.top_n !== undefined && (!Number.isInteger(args.top_n) || args.top_n < 1 || args.top_n > 100)) {
    return "top_n must be an integer between 1 and 100.";
  }
  if (args.filename !== undefined
      && (typeof args.filename !== "string" || args.filename.length > 120
        || [...args.filename].some((character) => character.charCodeAt(0) < 32))) {
    return "filename must be a short plain-text filename.";
  }
  if (args.query_lengths !== undefined) {
    const lengths = args.query_lengths;
    if (!lengths || typeof lengths !== "object" || Array.isArray(lengths)) {
      return "query_lengths must be an object mapping query identifiers to lengths.";
    }
    const entries = Object.entries(lengths);
    if (entries.length > 1000) return "query_lengths may contain at most 1,000 records.";
    for (const [queryId, length] of entries) {
      if (!queryId || queryId.length > 120 || /[\u0000-\u001f\u007f]/.test(queryId)
          || ["__proto__", "constructor", "prototype"].includes(queryId)
          || !Number.isInteger(length) || length < 1 || length > 10000) {
        return "query_lengths contains an invalid identifier or sequence length.";
      }
    }
  }
  return "";
}

export async function executeTool(name, args, deps = {}) {
  if (SITE_ASSISTANT_TOOL_IDS.includes(name)) return executeSiteRouteTool(args);
  // External scientific services run through their own validated adapter
  // layer. Inputs are checked against the strict tool schema; the model never
  // supplies a URL or arbitrary request target.
  if (PUBLIC_EXTERNAL_TOOL_IDS.includes(name)) {
    return executeExternalTool(name, args, deps);
  }
  // Protein capabilities are executed by the dedicated Worker-side executor.
  // They share this allowlist and the same function-call protocol; no second
  // chat provider or parallel assistant is introduced.
  if (PROTEIN_ASSISTANT_TOOL_IDS.includes(name)) {
    // Public chat only accepts local FASTA parsing. An accession lookup would
    // call UniProt/InterPro and is intentionally left to the Protein page.
    if (name === "protein.validate" && args?.mode !== "fasta") {
      return {
        ok: false,
        tool_id: name,
        error: { code: "tool_not_executable_from_chat", message: "Public chat can validate a pasted protein FASTA. Use the Protein page for accession lookups or annotation." }
      };
    }
    return executeProteinTool(name, args, deps);
  }
  if (MICROBIOME_ASSISTANT_TOOL_IDS.includes(name)) {
    return executeMicrobiomeTool(name, args, deps);
  }
  if (HANDOFF_ASSISTANT_TOOL_IDS.includes(name)) {
    return executeHandoffTool(name, args, deps);
  }
  if (EXTENDED_ASSISTANT_TOOL_IDS.includes(name)) {
    // The public chat's BLAST parser is a separate, bounded capability: it
    // consumes an already retrieved NCBI TSV and runs the existing in-Worker
    // JavaScript parser. It does not require a stored TSV dataset or a local
    // BLAST database, and it never submits a search or performs external egress.
    if (name === "microbiome-16s.blast-parse" || name === "microbiome-16s.taxonomy") {
      const chatInputError = validateChatBlastTsvInput(name, args);
      if (chatInputError) {
        return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: chatInputError } };
      }
      return name === "microbiome-16s.blast-parse"
        ? executeBlastParseTool(args, deps)
        : executeTaxonomyTool(args, deps);
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: "Tool arguments must be an object." } };
    }
    const tool = getTool(name);
    if (!tool) return refusal(name);
    const inputCheck = validateToolInput(tool, args);
    if (!inputCheck.valid) {
      return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: inputCheck.error } };
    }
    if (name === "microbiome-16s.blast-parse") return executeBlastParseTool(args, deps);
    if (name === "microbiome-16s.taxonomy") return executeTaxonomyTool(args, deps);
    if (name === "phylogenetics.validate") {
      if (typeof args.fasta_text !== "string" || !args.fasta_text) {
        return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: "fasta_text is required." } };
      }
      if (args.fasta_text.length > MAX_FASTA_CHARS) {
        return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: `fasta_text exceeds the declared ${MAX_FASTA_CHARS} character limit.` } };
      }
      return executePhyloValidateTool(args, deps);
    }
    return refusal(name);
  }
  if (!ASSISTANT_TOOL_IDS.includes(name)) return refusal(name);
  const tool = getTool(name);
  if (!tool) return refusal(name);
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: "Tool arguments must be an object." } };
  }

  const paramsCheck = validateParams(name, { sequence_type: args.sequence_type });
  if (!paramsCheck.valid) {
    return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: paramsCheck.error } };
  }
  const inputCheck = validateToolInput(tool, args);
  if (!inputCheck.valid) {
    return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: inputCheck.error } };
  }
  // Defense in depth: never process an inline FASTA larger than the transport
  // limit declared by the registry even if a caller bypassed the schema.
  if (args.fasta_text.length > MAX_FASTA_CHARS) {
    return { ok: false, tool_id: name, error: { code: "invalid_arguments", message: `fasta_text exceeds the declared ${MAX_FASTA_CHARS} character limit.` } };
  }

  const validate = typeof deps.validateFasta === "function" ? deps.validateFasta : validateFasta;
  const calculate = typeof deps.calculateStatistics === "function" ? deps.calculateStatistics : calculateStatistics;
  let validation;
  let statistics;
  try {
    validation = validate(args.fasta_text, args.sequence_type);
    if (name === "sequence-stats.profile") statistics = calculate(validation);
  } catch (error) {
    return {
      ok: false,
      tool_id: name,
      error: { code: "tool_execution_failed", message: safeMessage(error?.message, "The tool could not complete.") }
    };
  }
  if (!validation || typeof validation !== "object") {
    return { ok: false, tool_id: name, error: { code: "tool_execution_failed", message: "The tool returned no validation report." } };
  }

  // D5 model-facing data minimization ONLY: statistics are computed from the
  // full genuine validation above, then `validation.records[]` is reduced to
  // bounded scalars (id, length, valid, ambiguous, warnings, errors); raw
  // `sequence` is never returned to the model. The pure validator functions
  // (validateFasta / calculateStatistics) and human/local API behavior are
  // unchanged; `resultCard` still uses the full validation for counts.
  const output = { validation: minimizeSequenceStatsValidation(validation) };
  if (name === "sequence-stats.profile") {
    output.statistics = statistics;
    // Client-side artifact: bounded per-record table for download. The model
    // evidence above is unchanged; the artifact rides the tool event only.
    return {
      ok: true,
      tool_id: name,
      execution_location: "worker",
      backend_declared: tool.backend ?? "local-python",
      evidence: "actual tool output",
      limitations: [...(tool.limitations ?? [])],
      source: ASSISTANT_TOOL_SOURCE,
      output,
      result_card: resultCard(tool, validation, statistics),
      artifacts: artifactsList(
        artifact("Per-record statistics (CSV)", (args.filename ?? "sequences") + "-statistics.csv", "text/csv",
          recordsCsv(statistics?.records ?? [], ["id", "length", "gc_percent", "ambiguous", "valid"]))
      ),
      links: [{ label: "Open sequence statistics", href: "tools.html#tools", kind: "tool_page" }]
    };
  }
  return {
    ok: true,
    tool_id: name,
    execution_location: "worker",
    backend_declared: tool.backend ?? "local-python",
    evidence: "actual tool output",
    limitations: [...(tool.limitations ?? [])],
    source: ASSISTANT_TOOL_SOURCE,
    output,
    result_card: resultCard(tool, validation, statistics),
    artifacts: [],
    links: [{ label: "Open FASTA validation", href: "tools.html#tools", kind: "tool_page" }]
  };
}

export { validateFasta, calculateStatistics };
