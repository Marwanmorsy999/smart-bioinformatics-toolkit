// M7.18 project-aware research assistant — deterministic endpoints.
//
// Nothing in this module calls a model, submits a job, grants approval or
// invents a scientific value. Every project fact comes from the shared
// owner-scoped context loader; every result fact comes from the genuine stored
// microbiome result handler. Text is deterministic guidance about what a
// researcher could investigate, never an AI-generated answer.

import {
  jsonResponse, errorResponse, readJsonBody, safeString, nowIso, requireMethod
} from "../ai/_lib.js";
import {
  loadResearchContext, isValidProjectId, RESEARCH_NOTICE
} from "./_research-context.js";
import { buildPlan, DETERMINISTIC_PROVIDER } from "../ai/planner.js";
import { listCatalog, TOOL_CATALOG_VERSION } from "../../../providers/tools/registry.js";
import { handleResult } from "../ai/workflows/microbiome/engine.js";

export const MAX_QUESTION_CHARS = 2000;
export const MAX_BODY_CHARS = 16 * 1024;
export const DATASET_ID_PATTERN = /^ds_[0-9a-f]{16}$/;
export const RUN_ID_PATTERN = /^(job|run)_[0-9a-f]{16}$/;
export const SELF_RESULT_ORIGIN = "https://research-assistant.local";

const EPISTEMIC_NOTE =
  "Deterministic keyword classification of your question, not model output. " +
  "Evidence is limited to owner-scoped project DTO fields; 'wants' describe research intent, not dataset facts.";

const NO_EXECUTION_NOTE =
  "This planner produced a proposal only. Nothing was submitted, approved or executed; " +
  "approval happens through the existing plan approval UI and external egress needs separate scoped consent.";

const QUESTION_KINDS = Object.freeze([
  "group_comparison", "taxa_association", "sequence_comparison", "protein_region",
  "dataset_suitability", "result_interpretation", "general_method"
]);

const QUESTION_SIGNALS = Object.freeze([
  ["group_comparison", ["group", "groups", "grouping", "cohort", "cohorts", "treatment", "control", "compare", "comparison", "between"]],
  ["taxa_association", ["taxa", "taxon", "taxonomy", "genus", "species", "phylum", "family", "abundance", "microbiome", "microbiota", "asv"]],
  ["sequence_comparison", ["sequence", "sequences", "fasta", "alignment", "identity", "similarity", "homolog", "homology", "blast"]],
  ["protein_region", ["protein", "domain", "motif", "region", "residue", "interpro"]],
  ["dataset_suitability", ["suitable", "suitability", "format", "validation", "valid", "compatible", "fastq", "metadata", "dataset", "file"]],
  ["result_interpretation", ["result", "results", "interpret", "explain", "pcoa", "diversity", "shannon", "bray", "outcome", "run"]]
]);

const WANTS_BY_KIND = Object.freeze({
  group_comparison: ["Investigate descriptive differences between researcher-defined groups"],
  taxa_association: ["Investigate which taxa are associated with a researcher-defined variable"],
  sequence_comparison: ["Investigate similarity or difference between sequences or loci"],
  protein_region: ["Investigate a protein region, domain or site and its evidence"],
  dataset_suitability: ["Assess whether a registered dataset fits a proposed method"],
  result_interpretation: ["Explain a genuine stored result within its reported scope"],
  general_method: ["Clarify the research intent and an appropriate method"]
});

const MISSING_BY_KIND = Object.freeze({
  group_comparison: "Group labels are not present in the project DTOs; supply the grouping variable and its source before any comparison.",
  taxa_association: "Per-feature abundance and phenotype labels are not exposed by the project context; a genuine stored result and a defined outcome are required.",
  sequence_comparison: "Sequence bytes or accessions are not exposed by the project context; no sequence comparison can be grounded in these DTOs.",
  protein_region: "A protein sequence or accession is not exposed by the project context; no region call can be grounded in these DTOs.",
  dataset_suitability: "Dataset suitability needs a declared method plus the dataset's real format and validation state.",
  result_interpretation: "A stored result run_id is needed; project DTOs do not contain result measurements.",
  general_method: "A more specific research objective is needed before a method can be proposed."
});

function cap(items, limit) {
  return items.slice(0, limit);
}

function unique(items) {
  return [...new Set(items.filter((item) => typeof item === "string" && item.trim()))];
}

export function classifyQuestion(question) {
  const tokens = String(question ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const positions = new Map();
  tokens.forEach((token, index) => {
    if (!positions.has(token)) positions.set(token, index);
  });
  let best = null;
  for (const [kind, keywords] of QUESTION_SIGNALS) {
    const matches = keywords.filter((keyword) => positions.has(keyword));
    if (!matches.length) continue;
    const score = matches.length;
    const first = Math.min(...matches.map((keyword) => positions.get(keyword)));
    if (!best || score > best.score || (score === best.score && first < best.first)) {
      best = { kind, score, first };
    }
  }
  return best?.kind ?? "general_method";
}

function contextEvidence(context) {
  const from_project = [];
  const from_dataset = [];
  if (!context) return { from_project, from_dataset };
  const source = "owner-scoped project context";
  const project = context.project ?? {};
  const projectFields = ["id", "name", "description", "scientific_objective", "status", "dataset_count", "run_count"];
  for (const field of projectFields) {
    const value = project[field];
    if (value === null || value === undefined || value === "") continue;
    from_project.push({ field: `project.${field}`, value, source });
  }
  for (const run of context.runs ?? []) {
    if (run?.id && typeof run.state === "string") {
      from_project.push({ field: "run.state", value: `${run.id}: ${run.state}`, source });
    }
  }
  for (const dataset of context.datasets ?? []) {
    for (const field of ["id", "filename", "file_format", "validation_state", "source", "size_bytes"]) {
      const value = dataset?.[field];
      if (value === null || value === undefined || value === "") continue;
      from_dataset.push({ field: `dataset.${field}`, value, source });
    }
  }
  return { from_project: cap(from_project, 40), from_dataset: cap(from_dataset, 40) };
}

function questionClarification(kind) {
  switch (kind) {
    case "group_comparison": return "Which groups should be compared, and where are their labels recorded?";
    case "taxa_association": return "Which taxa or features and which outcome or variable should be associated, and from which stored result?";
    case "sequence_comparison": return "Which two sequences or loci should be compared, and are their real sequences or accessions available?";
    case "protein_region": return "Which protein sequence or accession and which region should be examined?";
    case "dataset_suitability": return "Which method are you evaluating this dataset against?";
    case "result_interpretation": return "Which stored run_id should be interpreted?";
    default: return "What specific research question do you want to investigate?";
  }
}

function badBody(error, request) {
  return errorResponse(error, 400, request);
}

// ---------------------------------------------------------- GET /context

export async function onContext(context) {
  const denied = requireMethod(context.request, "GET", "GET");
  if (denied) return denied;
  let projectId;
  try {
    projectId = new URL(context.request.url).searchParams.get("project");
  } catch {
    return errorResponse("Invalid request URL.", 400, context.request);
  }
  const loaded = await loadResearchContext(context.request, context.env, { projectId });
  if (loaded.error) return loaded.error;
  return jsonResponse(loaded.context, 200, context.request);
}

// ------------------------------------------------------- POST /questions

export async function onQuestion(context) {
  const denied = requireMethod(context.request, "POST", "POST");
  if (denied) return denied;
  const { request, env } = context;
  const { payload, error: bodyError } = await readJsonBody(request, MAX_BODY_CHARS);
  if (bodyError) return badBody(bodyError, request);
  if (typeof payload.question !== "string") return badBody("question must be text.", request);
  if (payload.question.length > MAX_QUESTION_CHARS) {
    return badBody(`question exceeds the ${MAX_QUESTION_CHARS} character limit.`, request);
  }
  const question = safeString(payload.question, MAX_QUESTION_CHARS);
  if (!question) return badBody("question must be non-empty text.", request);

  let loaded = null;
  if (payload.project !== undefined) {
    if (!isValidProjectId(payload.project)) return badBody("project must be a valid proj_<16 hex> id.", request);
    loaded = await loadResearchContext(request, env, { projectId: payload.project });
    if (loaded.error) return loaded.error;
  }

  const question_kind = classifyQuestion(question);
  const evidence = contextEvidence(loaded?.context ?? null);
  const missing_information = [];
  const clarifying_questions = [];
  if (!loaded) {
    missing_information.push("An owned project was not selected; no project facts can be reported.");
  } else {
    if (!loaded.context.datasets.length) {
      missing_information.push("No datasets are registered in this project.");
    }
    if (question_kind === "result_interpretation" && !loaded.context.runs.length) {
      missing_information.push("No runs are registered in this project; supply a run_id from a genuine stored result.");
    }
  }
  const kindMissing = MISSING_BY_KIND[question_kind];
  if (kindMissing) missing_information.push(kindMissing);
  clarifying_questions.push(questionClarification(question_kind));
  if (!loaded) clarifying_questions.push("Which owned project should be used as evidence for this question?");

  return jsonResponse({
    deterministic: true,
    question_kind,
    evidence,
    wants: unique(WANTS_BY_KIND[question_kind] ?? WANTS_BY_KIND.general_method),
    missing_information: cap(unique(missing_information), 10),
    clarifying_questions: cap(unique(clarifying_questions), 10),
    epistemic_note: EPISTEMIC_NOTE,
    generated_at: nowIso()
  }, 200, request);
}

// ------------------------------------------------------------ POST /plans

function catalogAlternatives(intent, question_kind, catalog) {
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const alternatives = [];
  const alphaBeta = () => {
    alternatives.push({
      method: "Descriptive alpha diversity (Shannon, observed features) from a genuine stored result",
      difference: "Summarises diversity within a single sample; it is not a between-group test.",
      when_to_use: "Use when the question concerns within-sample diversity recorded in a stored result."
    });
    alternatives.push({
      method: "Bray–Curtis beta diversity with PCoA from a genuine stored result",
      difference: "Summarises between-sample dissimilarity and ordination axes; it does not establish significance or group separation.",
      when_to_use: "Use when the question concerns how samples differ from one another."
    });
  };
  if (intent === "validate_and_profile" || question_kind === "dataset_suitability") {
    const profile = byId.get("sequence-stats.profile");
    if (profile) alternatives.push({
      method: `Local descriptive sequence statistics (${profile.id})`,
      difference: `${profile.scientific_purpose} It reports composition and length, not biological identity.`,
      when_to_use: "Use for FASTA structure or descriptive statistics; it cannot produce taxa calls."
        + ` Catalog availability: ${profile.availability}${profile.available ? "" : " (not available)"}.`
    });
    alphaBeta();
  }
  if (intent === "identify_taxa" || question_kind === "taxa_association") {
    const blast = byId.get("ncbi.blastn");
    if (blast) alternatives.push({
      method: `Consent-gated NCBI BLASTN (${blast.id})`,
      difference: `${blast.scientific_purpose} It requires external egress, the existing approval UI and separate scoped consent; this planner never submits it.`,
      when_to_use: "Use when real homology evidence is required; local statistics cannot yield taxa calls."
        + ` Catalog availability: ${blast.availability}${blast.available ? "" : " (not available)"}.`
    });
    const taxonomy = byId.get("microbiome-16s.taxonomy");
    if (taxonomy) alternatives.push({
      method: `Conservative taxonomy verdicts from parsed BLAST hits (${taxonomy.id})`,
      difference: `${taxonomy.scientific_purpose} It consumes existing parsed hits and retrieves no new evidence.`,
      when_to_use: "Use when genuine BLAST hits already exist and a conservative verdict is needed."
        + ` Catalog availability: ${taxonomy.availability}${taxonomy.available ? "" : " (not available)"}.`
    });
  }
  if (intent === "phylogenetics") alternatives.push({
    method: "Local deterministic alignment and neighbor-joining tree versus the approval-gated Galaxy path",
    difference: "The local adapters are declared local-only and heuristic; the Galaxy path is catalogued as partial/not production-ready with live-discovered tool ids and requires approval.",
    when_to_use: "Use the local path for exploratory hypotheses only; do not present either path as a publication-grade tree from this planner."
  });
  if (question_kind === "protein_region") {
    const annotate = byId.get("protein.annotate");
    const validate = byId.get("protein.validate");
    if (validate) alternatives.push({
      method: `Protein input validation (${validate.id})`,
      difference: `${validate.scientific_purpose} Validation is not evidence that a domain is present.`,
      when_to_use: "Use before interpreting any protein record."
    });
    if (annotate) alternatives.push({
      method: `Stored InterPro evidence review (${annotate.id})`,
      difference: `${annotate.scientific_purpose} A precomputed reference annotation is not an executed analysis.`,
      when_to_use: "Use only with an existing genuine protein record; this planner does not submit an InterProScan job."
    });
  }
  if (question_kind === "result_interpretation") alphaBeta();
  if (!alternatives.length) alternatives.push({
    method: "No alternative was identified from the real tool catalog for this question.",
    difference: "No capability was invented to fill the gap.",
    when_to_use: "Clarify the objective or choose a registered workflow."
  });
  return cap(alternatives, 4);
}

function buildStepView(step, catalogById, resolvedDatasetId) {
  const entry = catalogById.get(step.tool_id) ?? null;
  const externalEgress = (Array.isArray(entry?.external_destinations) && entry.external_destinations.length > 0)
    || step.external_egress === true;
  const outputs = entry?.output_schema?.required
    ?? Object.keys(entry?.output_schema?.properties ?? {});
  const why = (entry?.scientific_purpose || entry?.description
    || "The real catalog entry for this tool declares no purpose text.")
    + ` Declared availability: ${entry?.availability ?? "unavailable"}`
    + (entry?.available === true ? " (not executable from this endpoint)." : " (not available).");
  return {
    id: String(step.id),
    tool_id: String(step.tool_id),
    why: safeString(why, 600),
    params: step.params && typeof step.params === "object" ? step.params : {},
    inputs: resolvedDatasetId && Array.isArray(step.inputs) ? cap(step.inputs, 10) : [],
    expected_outputs: cap(outputs.filter((name) => typeof name === "string"), 20),
    dependencies: cap((entry?.dependencies ?? []).filter((item) => typeof item === "string"), 10)
      .map((item) => safeString(item, 300)),
    availability: typeof entry?.availability === "string" ? entry.availability : "unavailable",
    available: entry?.available === true && Boolean(resolvedDatasetId),
    external_egress: externalEgress === true,
    consent_required: step.consent_required === true || externalEgress === true
  };
}

export async function onPlan(context) {
  const denied = requireMethod(context.request, "POST", "POST");
  if (denied) return denied;
  const { request, env } = context;
  const { payload, error: bodyError } = await readJsonBody(request, MAX_BODY_CHARS);
  if (bodyError) return badBody(bodyError, request);
  if (typeof payload.question !== "string" || payload.question.length > MAX_QUESTION_CHARS) {
    return badBody(`question must be text within ${MAX_QUESTION_CHARS} characters.`, request);
  }
  const question = safeString(payload.question, MAX_QUESTION_CHARS);
  if (!question) return badBody("question must be non-empty text.", request);
  if (!isValidProjectId(payload.project)) return badBody("project must be a valid proj_<16 hex> id.", request);
  if (payload.dataset !== undefined && !DATASET_ID_PATTERN.test(String(payload.dataset))) {
    return badBody("dataset must be a valid ds_<16 hex> id.", request);
  }
  if (payload.result_run !== undefined && !RUN_ID_PATTERN.test(String(payload.result_run))) {
    return badBody("result_run must be a valid job_<16 hex> or run_<16 hex> id.", request);
  }

  const loaded = await loadResearchContext(request, env, { projectId: payload.project });
  if (loaded.error) return loaded.error;
  const { context: researchContext } = loaded;

  const clarifying = [];
  const knownDatasets = new Set(researchContext.datasets.map((item) => item.id));
  const requestedDataset = typeof payload.dataset === "string" ? payload.dataset : null;
  let resolvedDatasetId = null;
  if (!requestedDataset) {
    clarifying.push("Select a dataset from this project before any step can use an input.");
  } else if (!knownDatasets.has(requestedDataset)) {
    clarifying.push("The supplied dataset is not registered in this project; no input was bound to the proposed steps.");
  } else {
    resolvedDatasetId = requestedDataset;
  }
  if (payload.result_run !== undefined && !researchContext.runs.some((item) => item.id === payload.result_run)) {
    clarifying.push("The supplied result_run is not a registered run in this project; no stored result was bound to this plan.");
  }

  const question_kind = classifyQuestion(question);
  // No provider key, no remote call: the deterministic classifier is the only
  // intent source. buildPlan is a pure proposal builder, not an executor.
  const built = buildPlan({
    text: question,
    datasetId: resolvedDatasetId ?? "",
    provider: DETERMINISTIC_PROVIDER
  });
  if (built.clarifyingQuestion) clarifying.push(built.clarifyingQuestion);
  if (question_kind === "result_interpretation" && payload.result_run === undefined) {
    clarifying.push("Provide a result_run id to ground an interpretation in a genuine stored result.");
  }
  if (question_kind === "group_comparison") clarifying.push("Provide the group labels and their source; project DTOs do not contain them.");
  if (question_kind === "protein_region") clarifying.push("Provide a protein sequence or accession; no protein input is present in the project context.");

  const catalog = listCatalog();
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const steps = (built.plan?.steps ?? [])
    .filter((step) => byId.has(step.tool_id))
    .map((step) => buildStepView(step, byId, resolvedDatasetId));
  if (built.plan && steps.length === 0) {
    clarifying.push("No registered catalog tool matched the classified intent; no executable step was proposed.");
  }

  const limitations = cap(unique([
    RESEARCH_NOTICE,
    NO_EXECUTION_NOTE,
    ...(built.plan?.limitations ?? []),
    ...(steps.flatMap((step) => byId.get(step.tool_id)?.limitations ?? []))
  ]), 12);
  const required_inputs = cap(unique([
    ...(resolvedDatasetId ? [`dataset:${resolvedDatasetId}`] : ["dataset id (not selected)"]),
    ...steps.flatMap((step) => byId.get(step.tool_id)?.validation_requirements ?? [])
  ]), 20);
  const assumptions = cap(unique([
    "Intent was classified deterministically from question keywords, not by a model.",
    "Only DTO fields from this owner-scoped project are treated as project facts.",
    ...(built.plan?.intent === "identify_taxa"
      ? ["Taxonomic identification would require real external BLAST evidence; none was transmitted."] : []),
    ...(question_kind === "group_comparison"
      ? ["Any grouping variable must be supplied by the researcher; none is present in project DTOs."] : [])
  ]), 10);

  return jsonResponse({
    deterministic: true,
    execution: {
      submitted: false,
      requires_approval: true,
      consent_required: steps.some((step) => step.consent_required),
      approval_through: "existing plan approval UI",
      note: NO_EXECUTION_NOTE
    },
    objective: `Proposed approach for: ${question}`,
    required_inputs,
    preconditions: cap(unique([
      "The project and any bound dataset must be owned by the requesting principal.",
      "Every step requires explicit approval through the existing plan approval UI.",
      "External egress requires separate, scoped, short-lived consent; this endpoint grants none.",
      "No analysis result is produced by drafting this plan."
    ]), 10),
    steps,
    method_alternatives: catalogAlternatives(built.plan?.intent ?? null, question_kind, catalog),
    scientific_assumptions: assumptions,
    limitations,
    clarifying_questions: cap(unique(clarifying), 12),
    evidence_basis: {
      project_id: researchContext.project.id,
      dataset_id: resolvedDatasetId,
      catalog_version: TOOL_CATALOG_VERSION
    },
    generated_at: nowIso()
  }, 200, request);
}

// ------------------------------------------------------- POST /interpret

function available(field, reason) {
  return { field, value: "not available", reason };
}

// Only explicit test fields actually present in the stored response count as
// a statistical result. No test name, p-value or significance is inferred from
// descriptive diversity, ordination or taxonomy values.
const STAT_TEST_SOURCES = Object.freeze([
  ["statistical_tests", (result) => result.statistical_tests],
  ["statistics.tests", (result) => result.statistics?.tests],
  ["significance.tests", (result) => result.significance?.tests],
  ["differential_abundance.tests", (result) => result.differential_abundance?.tests]
]);

function reportedTestValue(value, max = 40) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.trim() && value.length <= max) return value.trim();
  return null;
}

function statisticalFindingsFrom(result, push, stored) {
  const findings = [];
  for (const [source, read] of STAT_TEST_SOURCES) {
    const value = read(result);
    const entries = Array.isArray(value) ? value
      : (value && typeof value === "object" && !Array.isArray(value) ? [value] : []);
    for (const entry of entries.slice(0, 10)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const pValue = reportedTestValue(
        entry.p_value ?? entry.pvalue ?? entry.p ?? entry.adjusted_p_value ?? entry.q_value);
      const test = reportedTestValue(entry.test ?? entry.test_name ?? entry.method, 120);
      if (!pValue && !test) continue;
      if (pValue) push(`${source}.p_value`, pValue, `${stored}.${source}`);
      if (test) push(`${source}.test`, test, `${stored}.${source}`);
      findings.push(pValue
        ? `Stored statistical test result from ${source}: ${test ? `test ${test}, ` : ""}p-value ${pValue}.`
        : `Stored statistical test name from ${source}: ${test}; no p-value is present in that entry.`);
    }
  }
  return cap(findings, 10);
}

function interpretStoredResult(result, question) {
  const evidence = [];
  const observations = [];
  const limitations = [];
  const unavailable = [];
  const push = (field, value, source) => {
    if (value === null || value === undefined || value === "") return;
    evidence.push({ field, value, source });
  };
  const stored = "genuine stored microbiome result";

  const status = typeof result.status === "string" ? result.status : "unknown";
  push("status", status, stored);
  push("run_id", result.run_id, stored);
  observations.push(`This is a stored artifact with status "${status}"; no new execution was performed.`);

  const asv = result.asv ?? {};
  if (Number.isFinite(asv.sample_count)) push("asv.sample_count", asv.sample_count, `${stored}.asv`);
  if (Number.isFinite(asv.feature_count)) push("asv.feature_count", asv.feature_count, `${stored}.asv`);
  if (Number.isFinite(asv.total_assignable_reads)) push("asv.total_assignable_reads", asv.total_assignable_reads, `${stored}.asv`);
  if (Number.isFinite(asv.rep_seq_count)) push("asv.rep_seq_count", asv.rep_seq_count, `${stored}.asv`);
  if (Number.isFinite(asv.sample_count) && Number.isFinite(asv.feature_count)) {
    observations.push(`The stored artifact reports ${asv.sample_count} samples and ${asv.feature_count} ASVs.`);
  }
  if (Number.isFinite(asv.total_assignable_reads)) {
    observations.push(`The stored artifact reports ${asv.total_assignable_reads} assignable reads.`);
  }

  const alphaSamples = Array.isArray(result.alpha?.samples) ? result.alpha.samples : [];
  const shannonValues = alphaSamples
    .map((sample) => (Number.isFinite(sample?.shannon) ? sample.shannon : null))
    .filter((value) => value !== null);
  for (const [index, sample] of alphaSamples.slice(0, 3).entries()) {
    push(`alpha.samples[${index}].sample_id`, sample?.sample_id, `${stored}.alpha.samples`);
    push(`alpha.samples[${index}].shannon`, sample?.shannon, `${stored}.alpha.samples`);
    push(`alpha.samples[${index}].observed_features`, sample?.observed_features, `${stored}.alpha.samples`);
  }
  if (shannonValues.length) {
    observations.push(`Shannon values are present for ${shannonValues.length} stored alpha-diversity sample(s); these are descriptive values, not a tested group difference.`);
  } else {
    unavailable.push(available("alpha.samples[].shannon", "No Shannon value is present in the stored alpha section."));
  }
  if (alphaSamples.some((sample) => sample && Object.hasOwn(sample, "faith_pd") && sample.faith_pd === null)) {
    unavailable.push(available("alpha.samples[].faith_pd",
      "Faith's PD is null in the stored result; it requires a valid rooted tree and none was computed."));
  }

  const beta = result.beta ?? {};
  if (Array.isArray(beta.samples)) push("beta.samples.count", beta.samples.length, `${stored}.beta`);
  push("beta.metric", beta.metric, `${stored}.beta`);
  const pcoa = result.pcoa ?? {};
  const variance = pcoa.variance_explained && typeof pcoa.variance_explained === "object"
    ? pcoa.variance_explained : {};
  for (const axis of ["PC1", "PC2", "PC3"]) {
    if (Number.isFinite(variance[axis])) push(`pcoa.variance_explained.${axis}`, variance[axis], `${stored}.pcoa`);
  }
  if (Object.keys(variance).length) {
    const units = typeof pcoa.variance_units === "string" ? pcoa.variance_units : "reported variance units";
    observations.push(`The stored ordination reports variance_explained for ${Object.keys(variance).join(", ")} in ${units}; ordination axes are descriptive.`);
  } else {
    unavailable.push(available("pcoa.variance_explained", "No ordination variance value is present in the stored result."));
  }

  const byFeature = result.taxonomy?.by_feature && typeof result.taxonomy.by_feature === "object"
    ? result.taxonomy.by_feature : {};
  const taxonomyKeys = Object.keys(byFeature).slice(0, 3);
  for (const key of taxonomyKeys) {
    const entry = byFeature[key] ?? {};
    push(`taxonomy.by_feature.${key}.feature_id`, entry.feature_id ?? key, `${stored}.taxonomy`);
    push(`taxonomy.by_feature.${key}.taxon`, entry.taxon, `${stored}.taxonomy`);
    if (Number.isFinite(entry.confidence)) {
      push(`taxonomy.by_feature.${key}.confidence`, entry.confidence, `${stored}.taxonomy`);
    }
  }
  if (!taxonomyKeys.length) {
    unavailable.push(available("taxonomy.by_feature", "No taxonomy assignments are present in the stored result."));
  }

  if (typeof result.integrity?.valid === "boolean") {
    push("integrity.valid", result.integrity.valid, `${stored}.integrity`);
    observations.push(`The stored artifact reports integrity.valid = ${result.integrity.valid}.`);
  }

  const statisticalFindings = statisticalFindingsFrom(result, push, stored);
  const interpretations = [];
  if (shannonValues.length > 1 && new Set(shannonValues).size > 1) {
    interpretations.push("Stored Shannon values differ across samples; this is a descriptive observation of the stored numbers, not a tested difference.");
  }
  if (Object.keys(variance).length) {
    interpretations.push("The stored ordination describes sample positions only; it does not establish group separation without group labels and a test.");
  }
  interpretations.push(statisticalFindings.length
    ? "Statistical findings are copied only from test fields present in the stored artifact; no statistical test was run by this endpoint."
    : "No statistical test was reported by the stored artifact, and no statistical test was run by this endpoint; no significance claim is supported.");
  interpretations.push("Taxonomy strings, when present, are assignments stored by the workflow; this endpoint did not re-identify any organism.");

  if (!statisticalFindings.length) {
    unavailable.push(available("statistical_significance",
      "No p-value or statistical test result was reported by the stored artifact; no test was run and none is implied."));
  }
  unavailable.push(available("group_labels",
    "Group labels are not present in the stored result; no between-group claim can be grounded here."));
  if (result.qc && result.qc.available === false) {
    unavailable.push(available("qc", typeof result.qc.reason === "string"
      ? result.qc.reason : "The stored result marks QC as unavailable."));
  }
  if (Array.isArray(result.unavailable_reasons)) {
    for (const reason of result.unavailable_reasons.slice(0, 8)) {
      if (typeof reason === "string") limitations.push(reason);
    }
  }
  if (Array.isArray(result.limitations)) {
    for (const item of result.limitations.slice(0, 12)) {
      if (typeof item === "string") limitations.push(item);
    }
  }
  limitations.push("This is a stored artifact read through the existing result endpoint; nothing was executed, approved or re-analysed.");
  limitations.push("Interpretation is deterministic text derived only from fields actually present in the stored result.");

  return {
    deterministic: true,
    run_id: String(result.run_id ?? ""),
    status,
    evidence: cap(evidence, 40),
    observations: cap(observations, 12),
    statistical_findings: statisticalFindings,
    interpretations: cap(interpretations, 10),
    hypotheses: [],
    limitations: cap(unique(limitations), 20),
    unavailable: cap(unavailable, 12),
    answer_scope: `Stored artifact only (run_id ${String(result.run_id ?? "")}, status ${status}). ` +
      "Descriptive reading of fields actually present; no new execution, "
      + (statisticalFindings.length
        ? "statistical findings limited to stored test results, "
        : "no significance test was reported, ")
      + "no group comparison and no taxonomic re-identification." +
      (question ? " The supplied question only selected which stored fields to surface; it was not answered by a model." : ""),
    generated_at: nowIso()
  };
}

function unavailablePayload(runId, reason) {
  return {
    deterministic: true,
    run_id: runId,
    status: "not_available",
    evidence: [],
    observations: ["No genuine stored result was available for this run; nothing was reconstructed."],
    statistical_findings: [],
    interpretations: [],
    hypotheses: [],
    limitations: ["This endpoint reads an existing stored result only; it does not execute, import or simulate a result."],
    unavailable: [available("stored_result", reason)],
    answer_scope: "No stored artifact was available. No scientific value is reported.",
    generated_at: nowIso()
  };
}

export async function onInterpret(context) {
  const denied = requireMethod(context.request, "POST", "POST");
  if (denied) return denied;
  const { request, env } = context;
  const { payload, error: bodyError } = await readJsonBody(request, MAX_BODY_CHARS);
  if (bodyError) return badBody(bodyError, request);
  const runId = String(payload.run_id ?? "");
  if (!RUN_ID_PATTERN.test(runId)) return badBody("run_id must be a valid job_<16 hex> or run_<16 hex> id.", request);
  if (payload.question !== undefined && (typeof payload.question !== "string" || payload.question.length > MAX_QUESTION_CHARS)) {
    return badBody(`question must be text within ${MAX_QUESTION_CHARS} characters.`, request);
  }
  const question = safeString(payload.question, MAX_QUESTION_CHARS);

  // Reuse the exact stored-result handler behind
  // /api/ai/workflows/microbiome/result. No fixture or parallel reader is used.
  const resultRequest = new Request(
    `${SELF_RESULT_ORIGIN}/api/ai/workflows/microbiome/result?run_id=${encodeURIComponent(runId)}`
  );
  let resultResponse;
  try {
    resultResponse = await handleResult(resultRequest, env);
  } catch {
    return jsonResponse(unavailablePayload(runId, "The stored result reader failed; nothing was reconstructed."),
      200, request);
  }
  if (!resultResponse.ok) {
    let reason = "No stored result was available for this run.";
    try {
      const body = await resultResponse.json();
      if (typeof body?.error === "string") reason = safeString(body.error, 300);
    } catch { /* keep the honest default */ }
    return jsonResponse(unavailablePayload(runId, reason), 200, request);
  }
  let result;
  try {
    result = await resultResponse.json();
  } catch {
    return jsonResponse(unavailablePayload(runId, "The stored result could not be parsed; nothing was reconstructed."),
      200, request);
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return jsonResponse(unavailablePayload(runId, "The stored result was not an object; nothing was reconstructed."),
      200, request);
  }
  return jsonResponse(interpretStoredResult(result, question), 200, request);
}

export function onRequest(context) {
  const path = new URL(context.request.url).pathname.replace(/\/+$/, "");
  if (path.endsWith("/context")) return onContext(context);
  if (path.endsWith("/questions")) return onQuestion(context);
  if (path.endsWith("/plans")) return onPlan(context);
  if (path.endsWith("/interpret")) return onInterpret(context);
  return errorResponse("Research assistant route not found.", 404, context.request);
}
