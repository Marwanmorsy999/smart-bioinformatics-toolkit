// M7.21 project-aware AI research orchestration endpoints.
//
// This module is the ONLY new orchestration surface. It deliberately reuses
// the existing human principal resolver, owner-scoped context loader, genuine
// stored-result reader, deterministic plan builder, tool catalog and provider
// architecture. It never calls a submit/approve/consent endpoint and never
// grants approval: every plan remains an unsubmitted proposal.
//
// Model text is isolated in `generated` and marked unverified. The `app_state`
// object is deterministic, server-verified metadata assembled by this module.

import {
  SQL, audit, getDb, getRow, insertRow, makeId,
  jsonResponse, errorResponse, readJsonBody, safeString, nowIso, requireMethod,
  validatePlan, validateRequestPayload
} from "../ai/_lib.js";
import { loadResearchContext, isValidProjectId, RESEARCH_NOTICE } from "./_research-context.js";
import { loadInterpretationResult } from "./_result-access.js";
import {
  hasAssociationIntent, classifyQuestion, MAX_QUESTION_CHARS,
  DATASET_ID_PATTERN, RUN_ID_PATTERN
} from "./research.js";
import { buildPlan, DETERMINISTIC_PROVIDER } from "../ai/planner.js";
import {
  listCatalog, TOOL_CATALOG_VERSION
} from "../../../providers/tools/registry.js";
import {
  requireHumanPrincipal, authErrorResponse
} from "../auth/_lib.js";
import {
  createOrchestrationModelClient, PROVIDER_ID, UNAVAILABLE_NOTICE, UNAVAILABLE_TYPE
} from "./_orchestration-model.js";
import { CONTRACT_LIMITS, validateOrchestrationResponse } from "./_orchestration-contract.js";

export const MAX_ORCHESTRATION_BODY_CHARS = 16 * 1024;
// Leave room for the model policy/output schema envelope in the final
// provider request; this is the metadata JSON budget, not the whole prompt.
export const MAX_MODEL_CONTEXT_CHARS = 4800;
export const CONTEXT_SOURCES = Object.freeze([
  "/api/assistant/context", "/api/tools/catalog"
]);
const RUN_RESULT_SOURCE = "/api/assistant/interpret";

const NO_EXECUTION_NOTE =
  "Nothing was submitted, approved or executed. Approval happens only through the existing plan approval UI; "
  + "external egress needs separate, scoped, short-lived consent. A model message is never approval or consent.";

const ASSOCIATION_NOTE =
  "This is a taxa-association question. Identification tools (BLAST/taxonomy) cannot answer it. "
  + "A genuine per-feature abundance table, sample metadata and a defined outcome or explanatory variable are required; "
  + "no suitable registered association/differential-abundance tool exists, so no analysis is proposed or executed.";

export const EXPLICIT_IDENTIFICATION_PATTERN = /(?=.*\b(sequence|sequences|fasta|nucleotide|dna|rna|16s|rrna|accession|alignment|blast|blastn|homolog|homology|similarity)\b)(?=.*\b(homolog|homology|identify|identification|blastn|blast|similarity)\b)/i;
const FORBIDDEN_BODY_KEYS = Object.freeze(["owner", "researcher_id", "user_id"]);

// --------------------------------------------------------- context minimization

function scrub(value, max) {
  let text = safeString(value, max);
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");
  text = text.replace(/\b[0-9a-f]{32,}\b/gi, "[digest]");
  text = text.replace(/https?:\/\/\S+/gi, "[url]");
  return text.slice(0, max);
}

function unique(items) {
  return [...new Set(items.filter((item) => typeof item === "string" && item.trim()))];
}

/**
 * Project a small, allowlisted, owner-scoped view for the model. No bytes,
 * storage refs, digests, owner ids, emails, secrets or raw rows are included.
 * This is metadata from server APIs, explicitly labelled as not a measurement.
 */
export function buildModelContext({ context, catalog = listCatalog(), resultObservations = [] } = {}) {
  const project = context?.project ?? {};
  const datasets = Array.isArray(context?.datasets) ? context.datasets : [];
  const runs = Array.isArray(context?.runs) ? context.runs : [];
  const advertised = catalog.filter((entry) => entry?.available === true);
  const tools = advertised.map((entry) => ({
    id: scrub(entry.id, 120),
    scientific_purpose: scrub(entry.scientific_purpose, 240),
    // "available" means the catalog exposes a path, not that end-to-end
    // execution has been verified. Preserve the catalog's readiness grade so
    // the model cannot silently upgrade a partial workflow into a live claim.
    availability: scrub(entry.availability ?? "unspecified", 40),
    available: entry.available === true,
    production_ready: typeof entry.production_ready === "boolean" ? entry.production_ready : null,
    availability_reason: scrub(entry.availability_reason, 180),
    execution_location: Array.isArray(entry.execution_location)
      ? entry.execution_location.slice(0, 4).map((location) => scrub(location, 40)) : [],
    limitations: unique(Array.isArray(entry.limitations) ? entry.limitations : [])
      .slice(0, 3).map((item) => scrub(item, 180)),
    params_schema_property_names: Object.keys(entry?.params_schema?.properties ?? entry?.input_schema?.properties ?? {})
      .slice(0, 20).map((name) => scrub(name, 100))
  }));
  const catalog_limitations = unique(
    advertised.flatMap((entry) => Array.isArray(entry?.limitations) ? entry.limitations : [])
  ).slice(0, 12).map((item) => scrub(item, 240));

  const modelContext = {
    project: {
      id: scrub(project.id, 120),
      name: scrub(project.name, 160),
      description: scrub(project.description, 300),
      scientific_objective: scrub(project.scientific_objective, 300),
      status: scrub(project.status, 80),
      dataset_count: Number.isFinite(project.dataset_count) ? project.dataset_count : datasets.length,
      run_count: Number.isFinite(project.run_count) ? project.run_count : runs.length
    },
    datasets: datasets.map((item) => ({
      id: scrub(item?.id, 120),
      filename: scrub(item?.filename, 160),
      file_format: scrub(item?.file_format, 80),
      validation_state: scrub(item?.validation_state, 80),
      source: scrub(item?.source, 120)
    })),
    runs: runs.map((item) => ({
      id: scrub(item?.id, 120),
      state: scrub(item?.state, 80),
      workflow_id: scrub(item?.workflow_id, 120)
    })),
    advertised_tools: tools,
    catalog_limitations,
    result_observations: resultObservations.slice(0, 30).map((item) => scrub(item, 300)),
    notice: "This context was supplied by owner-scoped server APIs "
      + "(/api/assistant/context and /api/tools/catalog) and is metadata only. "
      + "A catalog entry marked partial or production_ready=false is not an end-to-end verified execution path. "
      + "Never claim such a workflow ran or completed without a genuine provider job/result and provenance. "
      + "This context is not a measurement, a scientific result, an approval or a consent grant."
  };

  // Every mutation must be followed by a fresh serialization so `chars` and
  // `text` always describe the SAME final string. The final hard slice is a
  // last resort that makes the 6000-character guarantee unconditional.
  const TRUNCATION_MARKER = "…[truncated]";
  let text = JSON.stringify(modelContext);
  let truncated = false;
  const trims = [
    () => modelContext.runs.length ? (modelContext.runs.pop(), true) : false,
    () => modelContext.catalog_limitations.length ? (modelContext.catalog_limitations.pop(), true) : false,
    () => modelContext.datasets.length > 1 ? (modelContext.datasets.pop(), true) : false,
    // Keep genuine stored-result observations ahead of verbose catalog detail.
    // Readiness flags themselves are retained; secondary descriptions, extra
    // limits and parameter names are progressively shortened first.
    () => {
      const tool = modelContext.advertised_tools.find((item) => item.limitations?.length > 1);
      if (!tool) return false;
      tool.limitations.pop();
      return true;
    },
    () => {
      const tool = modelContext.advertised_tools.find((item) => item.params_schema_property_names?.length);
      if (!tool) return false;
      tool.params_schema_property_names.pop();
      return true;
    },
    () => {
      const tool = modelContext.advertised_tools.find((item) => item.execution_location?.length > 1);
      if (!tool) return false;
      tool.execution_location.pop();
      return true;
    },
    () => modelContext.advertised_tools.length > 6 ? (modelContext.advertised_tools.pop(), true) : false,
    () => modelContext.result_observations.length ? (modelContext.result_observations.pop(), true) : false,
    () => modelContext.advertised_tools.length ? (modelContext.advertised_tools.pop(), true) : false
  ];
  while (text.length > MAX_MODEL_CONTEXT_CHARS) {
    const trimmed = trims.some((trim) => trim());
    if (!trimmed) break;
    truncated = true;
    text = JSON.stringify(modelContext);
  }
  if (text.length > MAX_MODEL_CONTEXT_CHARS) {
    modelContext.notice = `Context truncated to ${MAX_MODEL_CONTEXT_CHARS} characters. ` + modelContext.notice;
    truncated = true;
    text = JSON.stringify(modelContext);
    if (text.length > MAX_MODEL_CONTEXT_CHARS) {
      const limit = Math.max(0, MAX_MODEL_CONTEXT_CHARS - TRUNCATION_MARKER.length);
      text = text.slice(0, limit) + TRUNCATION_MARKER;
    }
  }
  return {
    context: modelContext,
    text,
    chars: text.length,
    truncated,
    sources: resultObservations.length ? [...CONTEXT_SOURCES, RUN_RESULT_SOURCE] : [...CONTEXT_SOURCES]
  };
}

// Optional genuine result context. Only bounded scalar observations are read;
// a denial, a missing result or a store fault simply yields no result context.
async function boundedResultObservations(request, env, runId) {
  if (!/^job_[0-9a-f]{16}$/.test(runId)) {
    return { observations: [], note: "A run_ id cannot be bound: the stored-result reader accepts job_ ids only." };
  }
  try {
    const loaded = await loadInterpretationResult(request, env, runId);
    if (loaded.response || !loaded.result) {
      return { observations: [], note: "The referenced stored result was not available; no result context was supplied." };
    }
    const result = loaded.result;
    const observations = [];
    if (typeof result.status === "string") observations.push(`Stored result status: ${result.status}`);
    const asv = result.asv ?? {};
    if (Number.isFinite(asv.sample_count)) observations.push(`Stored result sample count: ${asv.sample_count}`);
    if (Number.isFinite(asv.feature_count)) observations.push(`Stored result ASV/feature count: ${asv.feature_count}`);
    if (Number.isFinite(asv.total_assignable_reads)) observations.push(`Stored result assignable reads: ${asv.total_assignable_reads}`);
    if (Number.isFinite(asv.rep_seq_count)) observations.push(`Stored result representative sequence count: ${asv.rep_seq_count}`);

    const alphaSamples = Array.isArray(result.alpha?.samples) ? result.alpha.samples : [];
    for (const sample of alphaSamples.slice(0, 5)) {
      if (sample && typeof sample.sample_id !== "undefined" && Number.isFinite(sample.shannon)) {
        observations.push(`Stored alpha diversity (Shannon) for ${sample.sample_id}: ${sample.shannon}`);
      }
      if (sample && typeof sample.sample_id !== "undefined" && Number.isFinite(sample.observed_features)) {
        observations.push(`Stored observed features for ${sample.sample_id}: ${sample.observed_features}`);
      }
    }
    if (alphaSamples.length) observations.push(`Stored alpha diversity samples reported: ${alphaSamples.length}`);

    const beta = result.beta ?? {};
    if (typeof beta.metric === "string") observations.push(`Stored beta diversity metric: ${beta.metric}`);
    if (Array.isArray(beta.samples)) observations.push(`Stored beta diversity samples reported: ${beta.samples.length}`);
    if (Array.isArray(beta.samples) && Array.isArray(beta.matrix) && beta.samples.length > 1 && Array.isArray(beta.matrix[0])) {
      const first = beta.samples[0];
      const second = beta.samples[1];
      const value = beta.matrix[0][1];
      if (typeof first === "string" && typeof second === "string" && Number.isFinite(value)) {
        observations.push(`Stored beta diversity (${beta.metric}) between ${first} and ${second}: ${value}`);
      }
    }

    const variance = (result.pcoa && typeof result.pcoa.variance_explained === "object")
      ? result.pcoa.variance_explained : {};
    for (const axis of ["PC1", "PC2", "PC3"]) {
      if (Number.isFinite(variance[axis])) observations.push(`Stored PCoA ${axis} variance explained: ${variance[axis]}`);
    }
    const pcoaCoordinates = Array.isArray(result.pcoa?.coordinates) ? result.pcoa.coordinates : [];
    for (const coordinate of pcoaCoordinates.slice(0, 3)) {
      if (coordinate && typeof coordinate.sample_id !== "undefined"
          && coordinate.values && typeof coordinate.values === "object") {
        for (const axis of ["PC1", "PC2", "PC3"]) {
          if (Number.isFinite(coordinate.values[axis])) {
            observations.push(`Stored PCoA coordinate for ${coordinate.sample_id} on ${axis}: ${coordinate.values[axis]}`);
          }
        }
      }
    }
    if (pcoaCoordinates.length) observations.push(`Stored PCoA coordinates reported: ${pcoaCoordinates.length}`);
    if (typeof result.taxonomy?.basis === "string" && result.taxonomy.basis.trim()) {
      observations.push(`Stored taxonomy basis: ${result.taxonomy.basis}`);
    }
    if (Array.isArray(result.provenance)) {
      observations.push(`Stored workflow provenance steps: ${result.provenance.length}`);
    }

    const byFeature = (result.taxonomy && typeof result.taxonomy.by_feature === "object")
      ? result.taxonomy.by_feature : {};
    const taxonomyKeys = Object.keys(byFeature).slice(0, 3);
    for (const key of taxonomyKeys) {
      const entry = byFeature[key] ?? {};
      const taxon = typeof entry.taxon === "string" ? entry.taxon : null;
      if (taxon) {
        observations.push(`Stored taxonomy assignment: ${taxon}${Number.isFinite(entry.confidence) ? ` (confidence ${entry.confidence})` : ""}`);
      }
    }
    const taxonomyCount = Object.keys(byFeature).length;
    if (taxonomyCount) observations.push(`Stored taxonomy assignments reported: ${taxonomyCount}`);

    if (typeof result.integrity?.valid === "boolean") observations.push(`Stored result integrity valid: ${result.integrity.valid}`);

    return {
      observations,
      note: observations.length
        ? "Only bounded scalar fields of a genuine stored result were supplied. No result body was sent."
        : "The stored result contained no bounded scalar fields to supply."
    };
  } catch {
    return { observations: [], note: "The stored-result reader was unavailable; no result context was supplied." };
  }
}

// --------------------------------------------------- tool validation / guardrails

function groundingTokens(minimized) {
  const modelContext = minimized?.context ?? {};
  const tokens = [
    modelContext.project?.id, modelContext.project?.name,
    ...(modelContext.datasets ?? []).flatMap((item) => [item.id, item.filename, item.file_format, item.validation_state]),
    ...(modelContext.runs ?? []).flatMap((item) => [item.id, item.state])
  ].filter((item) => typeof item === "string" && item.trim().length > 2);
  if (modelContext.project?.dataset_count === 0) tokens.push("no datasets", "no dataset");
  if (modelContext.project?.run_count === 0) tokens.push("no runs", "no run");
  return tokens.map((item) => item.toLowerCase());
}

function paramSchema(entry) {
  const params = entry?.params_schema?.properties ?? {};
  const inputs = entry?.input_schema?.properties ?? {};
  return { params, inputs };
}

function validateParams(entry, params) {
  const { params: properties, inputs } = paramSchema(entry);
  const allowed = { ...properties, ...inputs };
  const rejected = [];
  const accepted = {};
  for (const [key, value] of Object.entries(params ?? {})) {
    if (!Object.hasOwn(allowed, key)) {
      rejected.push({ tool_id: entry.id, key, reason: "not_in_schema" });
      continue;
    }
    const rule = allowed[key] ?? {};
    if (Array.isArray(rule.enum) && !rule.enum.includes(value)) {
      rejected.push({ tool_id: entry.id, key, reason: "outside_enum" });
      continue;
    }
    const expected = rule.type;
    const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    if (expected && expected !== actual) {
      rejected.push({ tool_id: entry.id, key, reason: "wrong_type" });
      continue;
    }
    accepted[key] = value;
  }
  return { accepted, rejected };
}

function missingPrerequisites(entry, acceptedParams) {
  const missing = [];
  const { params, inputs } = paramSchema(entry);
  for (const name of entry?.params_schema?.required ?? []) {
    if (!Object.hasOwn(acceptedParams, name)) missing.push(`Required parameter '${name}' is not supplied; no value was invented.`);
  }
  for (const name of entry?.input_schema?.required ?? []) {
    // This endpoint never binds bytes, accessions or result bodies to a tool.
    missing.push(`Required input '${name}' must come from a real, approved dataset; none was bound here.`);
  }
  return missing;
}

// Only values authorised by the real catalog (an enum member) or by the
// deterministic planner are exposed in app_state. Every other model-supplied
// value stays in `generated` and is explicitly unverified.
function deterministicParams(entry, acceptedParams, deterministicStep) {
  const properties = entry?.params_schema?.properties ?? {};
  const result = {};
  for (const [key, value] of Object.entries(acceptedParams ?? {})) {
    const rule = properties[key] ?? {};
    const catalogAuthorized = Array.isArray(rule.enum) && rule.enum.includes(value);
    const plannerAuthorized = Boolean(deterministicStep?.params
      && Object.hasOwn(deterministicStep.params, key) && deterministicStep.params[key] === value);
    result[key] = catalogAuthorized || plannerAuthorized
      ? value : "[value withheld: unverified model input]";
  }
  return result;
}

// Deterministic clarification strings derived only from the classified question
// and the existing planner's own clarifying question.
function deterministicClarification(kind, associationBlocked, deterministic) {
  if (associationBlocked) {
    return "Which genuine per-feature abundance table, sample metadata and defined outcome should be analysed?";
  }
  if (typeof deterministic?.clarifyingQuestion === "string" && deterministic.clarifyingQuestion) {
    return deterministic.clarifyingQuestion;
  }
  const byKind = {
    group_comparison: "Which researcher-defined groups should be compared, and where are their labels recorded?",
    taxa_association: "Which features and outcome should be associated, and from which genuine stored result?",
    sequence_comparison: "Which real sequences or accessions should be compared?",
    protein_region: "Which protein sequence or accession and which region should be examined?",
    dataset_suitability: "Which registered method is being evaluated for this dataset?",
    result_interpretation: "Which genuine stored run_id should be interpreted?"
  };
  return byKind[kind] ?? "Clarify the research objective and the owned inputs required before any tool can be proposed.";
}

function executionBoundary(plan) {
  return {
    submitted: false,
    requires_approval: true,
    consent_required: plan.steps.some((step) => step.consent_required === true),
    approval_via: "existing plan approval UI",
    approval_endpoint_hint: "/api/ai/plans/:id/approve",
    notice: NO_EXECUTION_NOTE
  };
}

/**
 * Turn a validated model object into a conservative, catalog-checked plan.
 * Unknown tools, unknown/out-of-enum params and tools outside the deterministic
 * intent mapping are never silently promoted to executable steps.
 */
export function assembleValidatedPlan({
  validated, catalog = listCatalog(), question = "", minimized = null,
  deterministic = {}, datasetId = null
} = {}) {
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const kind = classifyQuestion(question);
  const associationBlocked = hasAssociationIntent(question) || kind === "taxa_association";
  const explicitIdentification = EXPLICIT_IDENTIFICATION_PATTERN.test(String(question)) && !associationBlocked;
  const deterministicStepsById = new Map((deterministic?.plan?.steps ?? []).map((step) => [step.tool_id, step]));
  const deterministicIds = [...deterministicStepsById.keys()];
  const rejectedTools = [];
  const rejectedParams = [];
  const unavailableCandidates = [];
  const steps = [];              // app_state only: deterministic / catalog facts
  const generatedSteps = [];     // generated only: model-authored phrasing
  const recommendations = [];    // app_state only: catalog facts
  const generatedRecommendations = [];

  // Rejected model steps retain ALL of their authored text in `generated`
  // (never in app_state), with a deterministic reason code attached.
  function rejectedStepView(step, id, reasonCode) {
    return {
      id,
      tool_id: step.tool_id,
      rationale: step.rationale,
      data_required: step.data_required ?? "",
      params: step.params ?? {},
      expected_outputs: (step.expected_outputs ?? []).slice(0, 10),
      scientific_assumptions: (step.scientific_assumptions ?? []).slice(0, 10),
      missing_prerequisites: (step.missing_prerequisites ?? []).slice(0, 10),
      limitations: (step.limitations ?? []).slice(0, 10),
      status: "rejected",
      reason_code: reasonCode
    };
  }

  for (const [index, step] of (validated?.proposed_steps ?? []).entries()) {
    const toolId = step.tool_id;
    const entry = byId.get(toolId);
    const id = `orch_step_${index + 1}`;
    if (!entry) {
      rejectedTools.push({ tool_id: toolId, reason: "not_in_catalog" });
      generatedSteps.push(rejectedStepView(step, id, "not_in_catalog"));
      continue;
    }
    if (associationBlocked) {
      rejectedTools.push({ tool_id: toolId, reason: "association_intent_blocks_identification" });
      generatedSteps.push(rejectedStepView(step, id, "association_intent_blocks_identification"));
      continue;
    }
    if (explicitIdentification === false && /^ncbi\.blastn$|^microbiome-16s\.taxonomy$/.test(toolId)) {
      rejectedTools.push({ tool_id: toolId, reason: "identification_wording_required" });
      generatedSteps.push(rejectedStepView(step, id, "identification_wording_required"));
      continue;
    }
    if (entry.available !== true) {
      unavailableCandidates.push({ tool_id: toolId, availability: entry.availability ?? "unavailable", executable: false });
      generatedSteps.push(rejectedStepView(step, id, "tool_unavailable"));
      continue;
    }
    const checked = validateParams(entry, step.params ?? {});
    rejectedParams.push(...checked.rejected);
    const schemaMissing = missingPrerequisites(entry, checked.accepted);
    const intentMismatch = Boolean(deterministic?.plan && deterministicIds.length && !deterministicIds.includes(toolId));
    const deterministicMissing = intentMismatch
      ? ["The deterministic planner did not map this question to this tool; the rationale is unverified."] : [];
    const missing = [...schemaMissing, ...deterministicMissing];
    // Only the real catalog declares egress; the response contract does not
    // allow a model-supplied external_egress field.
    const externalEgress = Array.isArray(entry.external_destinations) && entry.external_destinations.length > 0;
    const catalogOutputs = (entry?.output_schema?.required ?? []).slice(0, 10);
    const catalogDependencies = (Array.isArray(entry?.dependencies) ? entry.dependencies : [])
      .filter((item) => typeof item === "string").slice(0, 10);
    const catalogLimitations = (Array.isArray(entry?.limitations) ? entry.limitations : [])
      .filter((item) => typeof item === "string").slice(0, 4);
    const status = missing.length ? "incomplete" : "proposed";

    steps.push({
      id,
      tool_id: toolId,
      params: deterministicParams(entry, checked.accepted, deterministicStepsById.get(toolId)),
      expected_outputs: catalogOutputs,
      dependencies: catalogDependencies,
      limitations: catalogLimitations,
      missing_prerequisites: unique(missing).slice(0, 10),
      status,
      catalog_availability: entry.availability ?? "unavailable",
      available: true,
      executable: false,
      external_egress: externalEgress,
      consent_required: externalEgress,
      requires_separate_consent: externalEgress,
      catalog_version: TOOL_CATALOG_VERSION
    });
    generatedSteps.push({
      id,
      tool_id: toolId,
      rationale: step.rationale,
      data_required: step.data_required ?? "",
      params: checked.accepted,
      expected_outputs: unique([...(step.expected_outputs ?? []), ...catalogOutputs]).slice(0, 10),
      scientific_assumptions: (step.scientific_assumptions ?? []).slice(0, 10),
      missing_prerequisites: unique([...(step.missing_prerequisites ?? []), ...missing]).slice(0, 10),
      limitations: (step.limitations ?? []).slice(0, 10),
      status,
      external_egress: externalEgress,
      consent_required: externalEgress,
      intent_mismatch: intentMismatch
    });
  }

  for (const recommendation of validated?.tool_recommendations ?? []) {
    const entry = byId.get(recommendation.tool_id);
    if (!entry) {
      rejectedTools.push({ tool_id: recommendation.tool_id, reason: "not_in_catalog" });
      generatedRecommendations.push({ tool_id: recommendation.tool_id, why: recommendation.why,
        available: false, executable: false, status: "rejected", reason_code: "not_in_catalog" });
      continue;
    }
    if (associationBlocked && /^ncbi\.blastn$|^microbiome-16s\.taxonomy$/.test(entry.id)) {
      rejectedTools.push({ tool_id: entry.id, reason: "association_intent_blocks_identification" });
      generatedRecommendations.push({ tool_id: entry.id, why: recommendation.why,
        available: entry.available === true, executable: false,
        status: "rejected", reason_code: "association_intent_blocks_identification" });
      continue;
    }
    const externalEgress = Array.isArray(entry.external_destinations) && entry.external_destinations.length > 0;
    recommendations.push({
      tool_id: entry.id,
      available: entry.available === true,
      executable: false,
      external_egress: externalEgress,
      catalog_availability: entry.availability ?? "unavailable"
    });
    generatedRecommendations.push({
      tool_id: entry.id,
      why: recommendation.why,
      available: entry.available === true,
      executable: false,
      external_egress: externalEgress
    });
  }

  const allowedRefs = new Set([
    ...CONTEXT_SOURCES, RUN_RESULT_SOURCE,
    minimized?.context?.project?.id,
    ...(minimized?.context?.datasets ?? []).map((item) => item.id),
    ...(minimized?.context?.runs ?? []).map((item) => item.id)
  ].filter(Boolean));
  // Model-authored evidence notes stay in `generated`. app_state records only
  // deterministic reason codes, never a model-provided reference string.
  const sources = [];
  const rejectedSources = [];
  for (const item of validated?.sources_evidence ?? []) {
    if (allowedRefs.has(item.ref)) sources.push(item); // { ref, note } -> generated only
    else rejectedSources.push({ reason_code: "not_in_supplied_context" });
  }

  const tokens = groundingTokens(minimized);
  const observations = [];
  const ungroundedObservations = [];
  for (const item of validated?.dataset_observations ?? []) {
    if (tokens.some((token) => item.toLowerCase().includes(token))) observations.push(item);
    else ungroundedObservations.push(item);
  }

  // Deterministic-only server facts. No model-authored string is copied here.
  const requiredInputs = unique([
    ...steps.flatMap((step) => step.missing_prerequisites),
    ...(deterministic?.plan ? [] : ["A more specific research objective and owned inputs"]),
    ...(associationBlocked
      ? ["per-feature abundance table (features x samples)", "sample metadata", "defined outcome or explanatory variable"]
      : [])
  ]).slice(0, 12);
  const limitations = unique([
    ...(deterministic?.plan?.limitations ?? []).slice(0, 4),
    ...(associationBlocked ? [ASSOCIATION_NOTE] : []),
    RESEARCH_NOTICE,
    NO_EXECUTION_NOTE
  ]).slice(0, 10);
  const clarifying = unique([
    deterministicClarification(kind, associationBlocked, deterministic)
  ]).slice(0, 8);
  const expectedOutputs = unique([
    ...steps.flatMap((step) => step.expected_outputs),
    ...(associationBlocked
      ? ["Proposed effect estimates with uncertainty only after a real, approved analysis", "Explicit outcome definition and multiple-testing plan"]
      : [])
  ]).slice(0, 10);

  const status = associationBlocked ? "blocked"
    : (!deterministic?.plan || !steps.length || rejectedTools.length || rejectedParams.length
        || steps.some((step) => step.status !== "proposed") ? "incomplete" : "proposed");

  const plan = {
    status,
    question_kind: kind,
    association_blocked: associationBlocked,
    explicit_identification: explicitIdentification,
    objective: `Deterministic catalog plan for a ${kind} question`,
    dataset_id: datasetId ?? null,
    steps,
    tool_recommendations: recommendations,
    required_inputs: requiredInputs,
    clarifying_questions: clarifying,
    limitations,
    expected_outputs: expectedOutputs,
    evidence_basis: {
      project_id: minimized?.context?.project?.id ?? null,
      dataset_id: datasetId ?? null,
      catalog_version: TOOL_CATALOG_VERSION,
      context_sources: minimized?.sources ?? [...CONTEXT_SOURCES]
    },
    execution: null
  };
  plan.execution = executionBoundary(plan);

  return {
    plan,
    // Every value below is model-authored and may ONLY be placed in `generated`.
    generated: {
      status: validated?.status ?? "incomplete",
      explanation: validated?.explanation ?? "",
      clarifying_questions: (validated?.clarifying_questions ?? []).slice(0, 8),
      dataset_observations: observations,
      proposed_steps: generatedSteps,
      required_inputs: unique(validated?.required_inputs ?? []).slice(0, 12),
      tool_recommendations: generatedRecommendations,
      limitations: (validated?.limitations ?? []).slice(0, 10),
      expected_outputs: (validated?.expected_outputs ?? []).slice(0, 10),
      sources_evidence: sources
    },
    rejected_tools: rejectedTools,
    rejected_params: rejectedParams,
    unavailable_candidates: unavailableCandidates,
    rejected_sources: rejectedSources,
    ungrounded_observations_count: ungroundedObservations.length,
    dataset_observations: observations,
    association_blocked: associationBlocked,
    explicit_identification: explicitIdentification
  };
}

function emptyValidated() {
  return {
    explanation: "", clarifying_questions: [], dataset_observations: [], proposed_steps: [],
    required_inputs: [], tool_recommendations: [], limitations: [], expected_outputs: [],
    sources_evidence: [], status: "incomplete"
  };
}

// App-owned deterministic steps for the no-provider path. These come from the
// existing planner plus the real catalog; no model text is involved and the
// steps remain unexecutable proposals.
export function deterministicSteps(deterministic, catalog) {
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  return (deterministic?.plan?.steps ?? []).map((step, index) => {
    const entry = byId.get(step.tool_id);
    if (!entry) return null;
    return {
      tool_id: step.tool_id,
      rationale: `The deterministic planner mapped this intent to a registered catalog tool: ${
        entry.scientific_purpose ?? entry.description ?? "no purpose declared"
      } This rationale is app-owned, not model-generated.`,
      data_required: "Real, owned inputs declared by the tool manifest.",
      params: step.params ?? {},
      expected_outputs: entry?.output_schema?.required ?? [],
      scientific_assumptions: [],
      missing_prerequisites: [],
      limitations: []
    };
  }).filter(Boolean);
}

function appState({ minimized, assembly, validation }) {
  return {
    deterministic: true,
    context: minimized.context,
    context_sources: minimized.sources,
    context_chars: minimized.chars,
    context_truncated: minimized.truncated,
    catalog_version: TOOL_CATALOG_VERSION,
    validation,
    plan: assembly.plan,
    execution: assembly.plan.execution
  };
}

function typedError({ error, request, app = null, extra = {} }) {
  return jsonResponse({
    available: false,
    error: error.message,
    type: error.type ?? "assistant_provider_unavailable",
    reason: error.reason ?? "no_enabled_llm_provider",
    generated: false,
    generated_section: null,
    app_state: app,
    auth_ok: error.auth_ok ?? null,
    provider: PROVIDER_ID,
    generated_at: nowIso(),
    notice: error.notice ?? UNAVAILABLE_NOTICE,
    ...(error.test_double ? { test_double: true, label: error.label } : {}),
    ...extra
  }, Number(error.status) || 503, request, {
    "X-Orchestration-Error": String(error.type ?? "assistant_provider_unavailable")
  });
}

// --------------------------------------------------------------- request gates

function forbiddenBodyField(payload) {
  for (const key of FORBIDDEN_BODY_KEYS) {
    if (Object.hasOwn(payload, key)) return key;
  }
  if (payload.project && typeof payload.project === "object" && Object.hasOwn(payload.project, "owner")) {
    return "project.owner";
  }
  return null;
}

async function requireHuman(request, env) {
  const principal = await requireHumanPrincipal(request, env);
  const unconfigured = authErrorResponse(request, principal);
  if (unconfigured) return { error: unconfigured };
  if (!principal || principal.kind !== "human" || !principal.owner) {
    return { error: errorResponse("A verified human session is required.", 401, request) };
  }
  return { principal };
}

/**
 * Persist an orchestration handoff into the existing canonical AI plan tables.
 * Only the deterministic planner output is persisted; model-authored text never
 * becomes executable. The selected dataset is re-read and verified against
 * the authenticated owner/project before its stored FASTA is validated.
 */
export async function persistApprovalHandoff({
  env, owner, projectId, datasetId, question, deterministic, idFactory, now = Date.now()
} = {}) {
  const unavailable = (reason, message) => ({
    available: false,
    reason,
    message: message || "A saved, approvable AI Workspace plan could not be created."
  });
  if (!datasetId) {
    return unavailable("dataset_required", "Select an owned FASTA dataset before opening an approval-ready plan.");
  }
  if (!deterministic?.plan) {
    return unavailable("no_supported_plan", "The deterministic planner did not produce a supported executable plan.");
  }
  const db = getDb(env);
  if (!db) return unavailable("database_unavailable", "The research database is unavailable; no approval plan was saved.");

  let dataset;
  try {
    dataset = await getRow(db, SQL.getDataset, [datasetId]);
  } catch {
    return unavailable("dataset_lookup_failed", "The selected dataset could not be checked; no approval plan was saved.");
  }
  if (!dataset || dataset.owner !== owner || dataset.project_id !== projectId) {
    return unavailable("dataset_not_owned", "The selected dataset is not available in this researcher's project.");
  }

  const inputCheck = validateRequestPayload({
    text: question,
    fasta: dataset.fasta_text,
    filename: dataset.filename,
    project_id: projectId
  });
  if (!inputCheck.valid) {
    const reason = typeof dataset.fasta_text === "string" && dataset.fasta_text.trim()
      ? "dataset_fasta_invalid" : "dataset_bytes_unavailable";
    return unavailable(reason, reason === "dataset_bytes_unavailable"
      ? "This project dataset is metadata-only. The existing approval flow requires valid FASTA bytes stored with the owned dataset; no job or approval was created."
      : "The stored FASTA failed validation. No approval-ready plan was saved.");
  }

  const createdAt = typeof now === "string" ? now : nowIso(now);
  const requestId = makeId("req", idFactory);
  const planId = makeId("plan", idFactory);
  const built = buildPlan({
    text: question, datasetId, requestId, planId, createdAt, idFactory,
    provider: DETERMINISTIC_PROVIDER
  });
  if (!built.plan) {
    return unavailable("no_supported_plan", built.clarifyingQuestion);
  }
  // The validation summary is deterministic and bounded. It contains no
  // sequence bytes and lets Workspace distinguish server preflight from an
  // unavailable browser-side FASTA copy after the persisted plan is loaded.
  built.plan.fasta_preflight = {
    valid: true,
    records: inputCheck.preflight.records
  };
  const checked = validatePlan(built.plan);
  if (!checked.valid) {
    return unavailable("canonical_plan_invalid", "The deterministic plan did not satisfy the existing AI approval contract.");
  }

  try {
    await insertRow(db, SQL.insertRequest, [
      requestId, projectId, datasetId, question.slice(0, 4000),
      built.plan.intent, built.plan.confidence, createdAt
    ]);
    await insertRow(db, SQL.setAiRequestOwner, [owner, requestId]);
    await insertRow(db, SQL.insertPlan, [
      planId, requestId, 1, JSON.stringify(built.plan), createdAt
    ]);
    await insertRow(db, SQL.setPlanOwner, [owner, planId]);
  } catch {
    return unavailable("plan_persistence_failed", "The plan could not be saved. No job was created.");
  }

  // Audit failure must not orphan a successfully persisted plan or convert a
  // safe, unsubmitted proposal into a failed request.
  try {
    await audit(db, {
      actor: owner,
      action: "assistant_orchestration_plan_created",
      target: planId,
      detail: { request_id: requestId, project_id: projectId, dataset_id: datasetId, intent: built.plan.intent },
      timestamp: createdAt,
      idFactory
    });
  } catch { /* best-effort audit after the owner-scoped plan rows are stored */ }

  return {
    available: true,
    status: "pending_user_approval",
    plan_id: planId,
    plan: built.plan,
    retrieval_endpoint: `/api/ai/plans/${planId}`,
    approval_endpoint: `/api/ai/plans/${planId}/approve`,
    notice: "The deterministic plan is saved for review. Saving or retrieving it creates no job and grants no consent."
  };
}

function deterministicFor(question, datasetId) {
  return buildPlan({ text: question, datasetId: datasetId ?? "", provider: DETERMINISTIC_PROVIDER });
}

function attachApprovalHandoff(assembly, approval) {
  if (!assembly?.plan) return;
  assembly.plan.approval_plan_id = approval?.available === true ? approval.plan_id : null;
  assembly.plan.execution = {
    ...assembly.plan.execution,
    approval_available: approval?.available === true,
    approval_plan_id: approval?.available === true ? approval.plan_id : null,
    retrieval_endpoint: approval?.available === true ? approval.retrieval_endpoint : null,
    approval_endpoint: approval?.available === true ? approval.approval_endpoint : null,
    approval_unavailable_reason: approval?.available === false ? approval.reason : null,
    approval_notice: approval?.message ?? approval?.notice ?? null,
    approval_endpoint_hint: approval?.available === true ? approval.approval_endpoint : null
  };
}

// --------------------------------------------------------------- GET /status

export async function onOrchestrationStatus(context) {
  const { request, env } = context;
  const denied = requireMethod(request, "GET", "GET");
  if (denied) return denied;

  // Live model discovery is a provider request. Gate it exactly like the
  // assistant status endpoint: anonymous/operator-only callers receive a
  // deterministic neutral payload with NO adapter or fetch call.
  const principal = await requireHumanPrincipal(request, env);
  const unconfigured = authErrorResponse(request, principal);
  if (unconfigured) return unconfigured;
  if (!principal || principal.kind !== "human" || !principal.owner) {
    return jsonResponse({
      available: false,
      reason: "human_session_required",
      enabled: null,
      configured: null,
      provider: PROVIDER_ID,
      generated: false,
      type: UNAVAILABLE_TYPE,
      notice: "AI model status requires a verified human session. No provider was contacted.",
      selected_model: null,
      generated_at: nowIso()
    }, 200, request);
  }
  const client = createOrchestrationModelClient(env, context.deps ?? {});
  return jsonResponse(await client.status(), 200, request);
}

function toStringArray(value) {
  if (Array.isArray(value)) {
    // Preserve structured model-authored entries exactly as JSON text so the
    // strict string-array contract can accept them without inventing content.
    return value.map((item) => {
      if (item && typeof item === "object") {
        try { return JSON.stringify(item); }
        catch { return item; }
      }
      return item;
    });
  }
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (value === null || value === undefined) return [];
  if (typeof value === "object") {
    // A routed model may place a structured observation/input/output object
    // where the contract requests an array of strings. Preserve the complete
    // model-authored value as JSON text; do not extract, summarize or invent.
    try { return [JSON.stringify(value)]; }
    catch { return value; }
  }
  return value; // unsupported primitives still fail strict validation
}

function toBoundedStringArray(value, maxChars) {
  const items = toStringArray(value);
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    if (typeof item !== "string" || item.length <= maxChars) return item;
    return item.slice(0, Math.max(0, maxChars - 1)) + "…";
  });
}

function safeModelFieldShape(value) {
  if (Array.isArray(value)) return { type: "array", length: value.length };
  if (value === null) return { type: "null" };
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key))
      .slice(0, 12);
    return { type: "object", keys };
  }
  return { type: typeof value };
}

function safeModelArrayItemShapes(value, maxItems = 8) {
  if (!Array.isArray(value)) return null;
  return value.slice(0, maxItems).map((item) => safeModelFieldShape(item));
}

function isKnownEvidenceReference(value) {
  return /^(?:proj_[0-9a-f]{16}|ds_[0-9a-f]{16}|(?:job|run)_[0-9a-f]{16})$/.test(value)
    || CONTEXT_SOURCES.includes(value) || value === RUN_RESULT_SOURCE;
}

function isMisplacedToolRecommendation(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && typeof value.tool_id === "string"
    && ["purpose", "why", "rationale", "params", "description"]
      .some((key) => Object.hasOwn(value, key)));
}

function collectEvidenceObjectRecords(value, records = [], depth = 0) {
  if (depth > 3 || records.length > CONTRACT_LIMITS.sources_evidence * 4) return records;
  if (Array.isArray(value)) {
    for (const item of value) collectEvidenceObjectRecords(item, records, depth + 1);
    return records;
  }
  if (!value || typeof value !== "object") return records;
  // Keep tool cards intact until the existing catalog-checking conversion
  // below has moved them into tool_recommendations. They are not evidence,
  // but must not be discarded while walking nested model output.
  if (isMisplacedToolRecommendation(value)) {
    records.push(value);
    return records;
  }

  const referenceKeys = ["ref", "id", "source_id", "source_key", "key", "source"];
  if (referenceKeys.some((key) => Object.hasOwn(value, key))) {
    records.push(value);
    return records;
  }

  // Some routed models return evidence as category buckets rather than an
  // array: { catalog: [...], context: [...], document_reference: [...] }.
  // Walk those buckets, but never treat category labels as evidence refs.
  // A map entry is promoted only when its key is itself a known owner-resource
  // or context reference, and its value contains an evidence note.
  for (const [key, item] of Object.entries(value)) {
    if (isKnownEvidenceReference(key) && typeof item === "string" && item.trim()) {
      records.push({ ref: key, note: item });
    } else if (isKnownEvidenceReference(key) && item && typeof item === "object" && !Array.isArray(item)) {
      records.push({ ref: key, ...item });
    } else if (item && typeof item === "object") {
      collectEvidenceObjectRecords(item, records, depth + 1);
    }
  }
  return records;
}

function coerceOrchestrationArrays(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const out = { ...raw };
  const stringArrayLimits = {
    clarifying_questions: CONTRACT_LIMITS.short_string,
    dataset_observations: CONTRACT_LIMITS.observation_string,
    required_inputs: CONTRACT_LIMITS.short_string,
    limitations: CONTRACT_LIMITS.short_string,
    expected_outputs: CONTRACT_LIMITS.observation_string
  };
  for (const [key, maxChars] of Object.entries(stringArrayLimits)) {
    // These are generated/model-authored display strings. Bound each item to
    // its schema maximum without adding scientific content; malformed scalar
    // types still pass through to strict validation and fail closed.
    out[key] = toBoundedStringArray(out[key], maxChars);
  }
  // Evidence is optional in substance but required as an array structurally.
  // An absent/null field means no evidence is being asserted; a present
  // malformed non-array still fails the strict contract.
  if (out.sources_evidence === undefined || out.sources_evidence === null) {
    out.sources_evidence = [];
  }
  // Real routed models occasionally return more observation strings than the
  // contract allows. Validate EVERY element first (same per-item rules the
  // contract uses: string, non-empty after trim, length cap, verbatim/no
  // rewrite, no invention); only when every element is valid do we cap the list
  // length. A single invalid element anywhere makes us leave the array intact
  // so the strict validator fails closed on it. Nothing is rewritten or dropped
  // before validation.
  if (Array.isArray(out.dataset_observations)) {
    const observations = out.dataset_observations;
    const everyValid = observations.every((item) =>
      typeof item === "string" &&
      item.length <= CONTRACT_LIMITS.observation_string &&
      item.trim().length > 0);
    if (everyValid) {
      out.dataset_observations = observations.slice(0, CONTRACT_LIMITS.dataset_observations);
    }
  }
  if (Array.isArray(out.proposed_steps)) {
    out.proposed_steps = out.proposed_steps.map((step) => {
      if (!step || typeof step !== "object" || Array.isArray(step)) return step;
      const s = { ...step };
      // Some compatible routed models express data requirements as a
      // structured JSON value instead of prose. Preserve the exact JSON
      // content as model-authored text; the contract still enforces its
      // length/type bound and it remains in the unverified generated section.
      if (Object.hasOwn(s, "data_required") && s.data_required !== null
          && typeof s.data_required === "object") {
        try { s.data_required = JSON.stringify(s.data_required); }
        catch { /* leave unrepresentable values untouched for strict rejection */ }
      }
      for (const key of ["expected_outputs", "scientific_assumptions",
        "missing_prerequisites", "limitations"]) {
        if (Object.prototype.hasOwnProperty.call(s, key)) {
          s[key] = toBoundedStringArray(s[key], CONTRACT_LIMITS.short_string);
        }
      }
      return s;
    });
  }
  if (Array.isArray(out.tool_recommendations)) {
    out.tool_recommendations = out.tool_recommendations.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      return { ...item };
    });
  }
  if (typeof out.status === "string") {
    // The model's status is descriptive only. Preserve recognized contract
    // states; unknown labels always become incomplete and can never declare
    // readiness, approval or execution.
    const status = out.status.trim().toLowerCase();
    if (!["proposed", "incomplete", "blocked", "ready"].includes(status)) {
      out.status = "incomplete";
    } else {
      out.status = status;
    }
  }
  // Evidence may arrive as a single record or as category buckets from a
  // compatible routed model. Normalize only explicit reference-bearing
  // records; category labels such as "catalog" and "document_reference" are
  // never promoted to refs. The downstream assembler still applies the
  // owner-scoped allowlist before retaining any item as evidence.
  if (out.sources_evidence && typeof out.sources_evidence === "object"
      && !Array.isArray(out.sources_evidence)) {
    const candidate = out.sources_evidence;
    if (["ref", "id", "source_id", "source_key", "key", "source"]
      .some((key) => Object.hasOwn(candidate, key))) {
      out.sources_evidence = [candidate];
    } else {
      out.sources_evidence = collectEvidenceObjectRecords(candidate);
    }
  }
  if (Array.isArray(out.sources_evidence)) {
    // Compatible routed models may wrap evidence in nested arrays or
    // category maps. Flatten only explicit reference-bearing records. Category
    // names are never promoted to refs; unsupported primitive entries remain
    // untouched so strict validation still rejects them.
    const flattenedEvidence = [];
    const referenceKeys = ["ref", "id", "source_id", "source_key", "key", "source"];
    for (const item of out.sources_evidence) {
      if (Array.isArray(item)
          || (item && typeof item === "object" && !Array.isArray(item)
            && !referenceKeys.some((key) => Object.hasOwn(item, key)))) {
        collectEvidenceObjectRecords(item, flattenedEvidence);
      } else {
        flattenedEvidence.push(item);
      }
    }
    out.sources_evidence = flattenedEvidence;
  }
  if (Array.isArray(out.sources_evidence)) {
    const evidenceRecords = [];
    const misplacedToolRecommendations = [];
    for (const item of out.sources_evidence) {
      if (isMisplacedToolRecommendation(item)) {
        const whyKey = ["why", "purpose", "rationale", "description"]
          .find((key) => typeof item[key] === "string");
        const why = whyKey
          ? item[whyKey]
          : "The model listed this catalog tool without supplying a rationale.";
        misplacedToolRecommendations.push({
          tool_id: item.tool_id,
          why: why.length > CONTRACT_LIMITS.rationale_string
            ? why.slice(0, CONTRACT_LIMITS.rationale_string - 1) + "…"
            : why
        });
      } else {
        evidenceRecords.push(item);
      }
    }
    out.sources_evidence = evidenceRecords;
    if (misplacedToolRecommendations.length) {
      if (out.tool_recommendations === undefined || out.tool_recommendations === null) {
        out.tool_recommendations = [];
      }
      if (Array.isArray(out.tool_recommendations)) {
        out.tool_recommendations = [
          ...out.tool_recommendations,
          ...misplacedToolRecommendations
        ];
      }
    }
  }
  if (Array.isArray(out.sources_evidence)) {
    out.sources_evidence = out.sources_evidence.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const source = { ...item };
      // Routed models may echo evidence with a small set of common field
      // aliases. Normalize only these known synonyms; the strict validator
      // rejects everything else, and the assembler filters every ref against
      // the owner-scoped context before anything is retained as evidence.
      if (!Object.hasOwn(source, "ref")) {
        const alias = ["id", "source_id", "source_key", "key", "source"].find((key) => Object.hasOwn(source, key));
        if (alias) {
          const candidate = source[alias];
          if (typeof candidate === "string") source.ref = candidate;
          else if (alias === "source" && candidate !== null
              && typeof candidate === "object" && !Array.isArray(candidate)) {
            const nestedRef = candidate.ref ?? candidate.id ?? candidate.source_id;
            if (typeof nestedRef === "string") source.ref = nestedRef;
          } else {
            source.ref = candidate;
          }
          delete source[alias];
        }
      }
      if (!Object.hasOwn(source, "note")) {
        const alias = ["description", "value", "fact", "claim", "evidence_description", "assertion", "evidence", "citation", "statement"].find((key) => Object.hasOwn(source, key));
        if (alias) {
          const candidate = source[alias];
          if (typeof candidate === "string") source.note = candidate;
          else if (candidate !== null && typeof candidate === "object") {
            try { source.note = JSON.stringify(candidate); }
            catch { source.note = candidate; }
          } else source.note = candidate;
          delete source[alias];
        }
      }
      // Routed models sometimes attach harmless evidence descriptors such as
      // `type` and `caveat` to the {ref,note} record. Preserve those details
      // as unverified note text, but only for these two explicitly recognized
      // string fields. Every other unknown field remains untouched so the
      // strict contract below continues to reject it.
      const metadataKeys = ["type", "caveat", "locator"];
      const metadataValues = {};
      const knownMetadataIsWellFormed = metadataKeys.every((key) => {
        if (!Object.hasOwn(source, key)) return true;
        const value = source[key];
        if (typeof value === "string" && value.trim()
            && value.length <= CONTRACT_LIMITS.short_string) {
          metadataValues[key] = value.trim();
          return true;
        }
        // A locator may be a small structured model descriptor. Keep it as
        // inert JSON text in the unverified note; never dereference it, treat it
        // as a reference, or use it for authorization or external egress.
        if (key === "locator" && value && typeof value === "object") {
          try {
            const encoded = JSON.stringify(value);
            if (encoded && encoded.length <= CONTRACT_LIMITS.short_string) {
              metadataValues[key] = encoded;
              return true;
            }
          } catch { /* malformed/circular values remain strict errors */ }
        }
        return false;
      });
      const hasKnownMetadata = Object.keys(metadataValues).length > 0;
      if (hasKnownMetadata && knownMetadataIsWellFormed
          && typeof source.note === "string" && source.note.trim()) {
        const annotations = [];
        if (metadataValues.type) annotations.push(`Evidence type: ${metadataValues.type}.`);
        if (metadataValues.caveat) annotations.push(`Caveat: ${metadataValues.caveat}`);
        if (metadataValues.locator) annotations.push(`Evidence locator (unverified): ${metadataValues.locator}`);
        const note = [source.note.trim(), ...annotations].join(" ");
        if (note.length <= CONTRACT_LIMITS.rationale_string) {
          source.note = note;
          for (const key of metadataKeys) {
            if (Object.hasOwn(metadataValues, key)) delete source[key];
          }
        }
      }
      return source;
    });
  }
  return out;
}

// --------------------------------------------------------------- POST /reason

export async function onOrchestrationReason(context) {
  const { request, env } = context;
  const denied = requireMethod(request, "POST", "POST");
  if (denied) return denied;

  const { payload, error: bodyError } = await readJsonBody(request, MAX_ORCHESTRATION_BODY_CHARS);
  if (bodyError) return errorResponse(bodyError, 400, request);
  const forbidden = forbiddenBodyField(payload);
  if (forbidden) {
    return errorResponse(`Client-supplied identity field is not accepted: ${forbidden}.`, 400, request);
  }
  if (typeof payload.question !== "string" || payload.question.length > MAX_QUESTION_CHARS) {
    return errorResponse(`question must be text within ${MAX_QUESTION_CHARS} characters.`, 400, request);
  }
  const question = safeString(payload.question, MAX_QUESTION_CHARS);
  if (!question) return errorResponse("question must be non-empty text.", 400, request);
  if (!isValidProjectId(payload.project)) {
    return errorResponse("project must be a valid proj_<16 hex> id.", 400, request);
  }
  if (payload.dataset !== undefined && !DATASET_ID_PATTERN.test(String(payload.dataset))) {
    return errorResponse("dataset must be a valid ds_<16 hex> id.", 400, request);
  }
  if (payload.result_run !== undefined && !RUN_ID_PATTERN.test(String(payload.result_run))) {
    return errorResponse("result_run must be a valid job_<16 hex> or run_<16 hex> id.", 400, request);
  }

  const auth = await requireHuman(request, env);
  if (auth.error) return auth.error;

  // Owner comes ONLY from the verified principal. A cross-owner project is a
  // 404 from the shared loader; no existence signal leaks to the caller.
  const loaded = await loadResearchContext(request, env, {
    projectId: payload.project, owner: auth.principal.owner
  });
  if (loaded.error) return loaded.error;

  const knownDatasets = new Set(loaded.context.datasets.map((item) => item.id));
  const datasetId = knownDatasets.has(payload.dataset) ? payload.dataset : null;
  const result = payload.result_run !== undefined
    ? await boundedResultObservations(request, env, payload.result_run)
    : { observations: [], note: null };
  const catalog = listCatalog();
  const minimized = buildModelContext({ context: loaded.context, catalog, resultObservations: result.observations });
  if (result.note) minimized.context.result_context_note = scrub(result.note, 300);
  const deterministic = deterministicFor(question, datasetId);
  // The persisted canonical plan must obey the same intent guards as the
  // orchestration display plan. In particular, a taxa-association question is
  // not an identification request; an incidental "taxa"/"species" token must
  // never create an approval-ready BLAST step.
  const associationBlocked = hasAssociationIntent(question)
    || classifyQuestion(question) === "taxa_association";
  const explicitIdentification = EXPLICIT_IDENTIFICATION_PATTERN.test(question) && !associationBlocked;
  const handoffAllowed = !associationBlocked
    && (deterministic?.plan?.intent !== "identify_taxa" || explicitIdentification);
  const approval = await persistApprovalHandoff({
    env,
    owner: auth.principal.owner,
    projectId: payload.project,
    datasetId,
    question,
    deterministic: handoffAllowed ? deterministic : { plan: null, clarifyingQuestion: ASSOCIATION_NOTE },
    idFactory: context.deps?.idFactory,
    now: typeof context.deps?.now === "function" ? context.deps.now() : Date.now()
  });

  const client = createOrchestrationModelClient(env, context.deps ?? {});
  const baseValidated = emptyValidated();
  if (deterministic.plan) baseValidated.proposed_steps = deterministicSteps(deterministic, catalog);
  const baseAssembly = assembleValidatedPlan({
    validated: baseValidated, catalog, question, minimized, deterministic, datasetId
  });
  attachApprovalHandoff(baseAssembly, approval);
  const baseApp = appState({
    minimized,
    assembly: baseAssembly,
    validation: {
      valid: null,
      model_response_received: false,
      errors: [],
      rejected_tools: baseAssembly.rejected_tools,
      rejected_params: baseAssembly.rejected_params,
      rejected_sources: baseAssembly.rejected_sources,
      ungrounded_observations_count: baseAssembly.ungrounded_observations_count,
      catalog_version: TOOL_CATALOG_VERSION
    }
  });

  // The inference seam performs its own config, authorization, governor and
  // provider checks. Do not issue a second /v1/models discovery request here:
  // model routing is server-pinned to "auto", and discovery can fail
  // independently of a working /v1/chat/completions endpoint. The dedicated
  // GET status route retains live model discovery for availability display.
  const advertised = catalog.filter((entry) => entry?.available === true).map((entry) => entry.id);
  const outcome = await client.reason({
    request,
    question,
    modelContextText: minimized.text,
    availableToolIds: advertised,
    contextSources: minimized.sources
  });

  if (!outcome.ok) {
    return typedError({
      error: {
        ...outcome.error,
        notice: outcome.error.reason === "validation_error"
          ? "The provider response failed structured validation. Nothing was generated."
          : UNAVAILABLE_NOTICE,
        ...(outcome.meta?.test_double ? { test_double: true, label: outcome.meta.label } : {})
      },
      request,
      extra: { plan: approval.available ? approval.plan : null, approval },
      app: {
        ...baseApp,
        validation: {
          ...baseApp.validation,
          errors: [outcome.error.message],
          provider_reason: outcome.error.reason,
          ...(outcome.meta?.provider_failure_class ? {
            provider_error_code: outcome.meta.provider_error_code,
            provider_http_status: outcome.meta.provider_http_status,
            provider_failure_class: outcome.meta.provider_failure_class,
            provider_response_received: outcome.meta.provider_response_received === true,
            ...(Number.isInteger(outcome.meta.provider_output_text_length) ? {
              provider_finish_reason: outcome.meta.provider_finish_reason,
              provider_output_text_length: outcome.meta.provider_output_text_length,
              provider_tool_calls_count: outcome.meta.provider_tool_calls_count,
              provider_output_tokens: outcome.meta.provider_output_tokens,
              provider_total_tokens: outcome.meta.provider_total_tokens,
              provider_refusal_present: outcome.meta.provider_refusal_present === true
            } : {})
          } : {})
        }
      }
    });
  }

  // Defensive coercion: some real providers return string values where the
  // contract requires arrays (e.g. a single limitation as a string). Coerce a
  // scalar string into a one-element array so the model's phrasing is not
  // silently dropped, while every value still has to pass strict validation.
  // This is parsing normalization, not a fallback or fabrication.
  const coerced = coerceOrchestrationArrays(outcome.raw);
  const checked = validateOrchestrationResponse(coerced);
  if (!checked.valid) {
    return typedError({
      error: {
        reason: "validation_error", code: "validation_error", type: "assistant_validation_error",
        status: 502, auth_ok: null,
        message: "The provider response did not satisfy the orchestration contract. Nothing was generated.",
        notice: "The structured response failed validation. No fabricated reply was substituted.",
        ...(outcome.meta?.test_double ? { test_double: true, label: outcome.meta.label } : {})
      },
      request,
      extra: { plan: approval.available ? approval.plan : null, approval },
      app: {
        ...baseApp,
        validation: {
          ...baseApp.validation,
          valid: false,
          model_response_received: true,
          errors: checked.errors.slice(0, 20),
          // Diagnostic only: reveal shape, never model-authored field values.
          model_field_shapes: {
            sources_evidence: safeModelFieldShape(coerced?.sources_evidence),
            sources_evidence_items: safeModelArrayItemShapes(coerced?.sources_evidence, CONTRACT_LIMITS.sources_evidence),
            dataset_observations_items: safeModelArrayItemShapes(coerced?.dataset_observations, CONTRACT_LIMITS.dataset_observations)
          },
          provider: outcome.meta.provider,
          model: outcome.meta.model,
          source: outcome.meta.source
        }
      }
    });
  }

  const assembly = assembleValidatedPlan({
    validated: checked.value, catalog, question, minimized, deterministic, datasetId
  });
  attachApprovalHandoff(assembly, approval);
  // Provenance boundary: every model-authored string lives in this object.
  // `app_state` below is assembled from server/catalog facts only.
  const generated = {
    by: "model",
    provider: outcome.meta.provider,
    model: outcome.meta.model,
    source: outcome.meta.source,
    generated_at: outcome.meta.generated_at,
    evidence_status: "unverified",
    ...assembly.generated,
    usage: outcome.meta.usage,
    usage_source: outcome.meta.usage_source,
    notice: "AI-generated phrasing only. No scientific measurement or citation is asserted.",
    ...(outcome.meta.test_double
      ? { test_double: true, label: outcome.meta.label }
      : { test_double: false })
  };

  return jsonResponse({
    available: true,
    generated,
    plan: approval.available ? approval.plan : null,
    approval,
    app_state: appState({
      minimized,
      assembly,
      validation: {
        valid: true,
        model_response_received: true,
        errors: [],
        provider: outcome.meta.provider,
        model: outcome.meta.model,
        source: outcome.meta.source,
        rejected_tools: assembly.rejected_tools,
        rejected_params: assembly.rejected_params,
        rejected_sources: assembly.rejected_sources,
        ungrounded_observations_count: assembly.ungrounded_observations_count,
        catalog_version: TOOL_CATALOG_VERSION
      }
    }),
    generated_at: nowIso(),
    notice: RESEARCH_NOTICE
  }, 200, request, { "X-Orchestration-Source": "provider.submitJob" });
}

export function onRequest(context) {
  const path = new URL(context.request.url).pathname.replace(/\/+$/, "");
  if (path.endsWith("/orchestration/status")) return onOrchestrationStatus(context);
  if (path.endsWith("/orchestration/reason")) return onOrchestrationReason(context);
  return errorResponse("Orchestration route not found.", 404, context.request);
}
