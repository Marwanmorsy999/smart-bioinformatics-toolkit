// GET /api/ai/runs/:id/recovery — evidence-only reconstruction of a stored AI run.
//
// Read-only sibling of /api/ai/runs/:id. It NEVER calls a tool, submits a job,
// reconstructs a result from a screenshot/cache, or invents a missing value.
// Every field comes from the stored plan/job/artifact rows or is explicitly
// null with a reason. Metrics are RECOMPUTED from the original stored artifact
// content with the same honest validators the run workflow uses; they are not
// represented as a stored validation record.

import { RAREFIED_COUNTS_BASIS } from "../../../../../public/js/diversity-note.js";
import {
  SQL,
  errorResponse,
  getDb,
  getRow,
  hashInput,
  jsonResponse,
  listRows,
  parseJson,
  requireMethod,
  toArtifactDto
} from "../../_lib.js";
import {
  classifyPhyloArtifact,
  iqtreeReportExcerpt,
  parseIqtreeReport
} from "../../workflows/phylo/run.js";
import {
  computeAlignmentMetrics,
  computeTreeMetrics,
  parseNewick
} from "../../workflows/phylo/validators.js";
import {
  aggregateByRank, computeBrayCurtis, ordinationEvidence, parseAlphaDiversity,
  parseDistanceMatrix, parseFeatureTable, parsePcoa, parseQcSummary,
  parseRepSeqsFasta, parseTaxonomyTsv, validateFeatureTableIntegrity
} from "../../workflows/microbiome/parsers.js";
import { authorizeMicrobiomeAccess } from "../../workflows/microbiome/ownership.js";
import { authorizeRunAccess } from "../../run_ownership.js";

const PROTEIN_KINDS = new Set([
  "protein_input_fasta", "protein_annotation_json", "protein_provider_json",
  "protein_annotations_tsv", "protein_annotations_gff3", "protein_report", "protein_summary"
]);

const PROTEIN_REASONS = Object.freeze({
  noInput: "No stored artifact could be classified as protein input FASTA; the genuine protein input is null.",
  noAnnotation: "No stored protein annotation JSON artifact was found; parsed evidence is null.",
  noReport: "No stored protein report artifact was found; the report is null.",
  noSummary: "No stored machine-readable protein summary artifact was found; the summary is null.",
  noProvider: "No stored provider JSON artifact was found; raw provider evidence is null.",
  running: "This run has no stored result yet; no annotation was reconstructed. The original execution state is reported verbatim."
});

const REASONS = Object.freeze({
  noAlignment: "No stored artifact could be classified as an alignment; alignment_text is null.",
  noReport: "No stored artifact could be classified as an IQ-TREE report; report-derived fields are null.",
  noTree: "No parseable final tree was found in the stored artifacts or report; tree_newick is null.",
  startingTreeNotDisplayed: "This artifact is the BIONJ/starting tree, not the final maximum-likelihood tree; it is retained as evidence and not displayed.",
  noStoredValidation: "The stored run record has no validation_json; no stored validation is claimed. Metrics below were recomputed from original stored artifact content.",
  noChecksum: "No stored sha256 was present for this artifact; checksum_match is null.",
  checksumUnavailable: "SHA-256 could not be recomputed in this environment; checksum_match is null.",
  noPlan: "No stored plan row was found; plan-derived input and params are null.",
  noProvenance: "No stored provenance_json was present; provenance is null."
});

function cleanText(value, max = 500) {
  return typeof value === "string" ? value.trim().slice(0, max) : null;
}

// Sequence identifiers are ONLY first whitespace-delimited tokens of genuine
// FASTA headers in the stored alignment artifact. Never the sequence itself.
function firstTokenIdentifiers(fastaText, limit = 25) {
  const source = String(fastaText ?? "").replace(/\r\n?/g, "\n");
  const seen = new Set();
  const ids = [];
  for (const line of source.split("\n")) {
    if (!line.startsWith(">")) continue;
    const token = cleanText(line.slice(1), 200)?.split(/\s+/)[0] ?? "";
    if (!/^[A-Za-z0-9_.:|-]+$/.test(token) || seen.has(token)) continue;
    seen.add(token);
    ids.push(token);
    if (ids.length >= limit) break;
  }
  return ids;
}

function deriveWorkflowType(plan, jobs) {
  const toolText = [
    ...(Array.isArray(plan?.steps) ? plan.steps.map((step) => step?.tool_id) : []),
    ...jobs.map((job) => job?.tool_id)
  ].filter((value) => typeof value === "string").join(" ").toLowerCase();
  // M7.14: stored microbiome tool ids and plan workflow_type are authoritative
  // and are checked FIRST, before the legacy 16S BLAST classification.
  if (/microbiome\.|microbiome-worker|dada2_denoise|demux_emp_single/.test(toolText)
    || plan?.workflow_type === "microbiome") return "microbiome";
  // M7.13: stored protein tool ids and plan workflow_type are authoritative.
  if (/protein\.|protein-worker|protein_validate|protein_annotate|protein_run/.test(toolText)
    || plan?.workflow_type === "protein" || plan?.domain === "protein-annotation") return "protein";
  if (/iqtree|mafft|phylo|tree/.test(toolText) || plan?.domain === "phylogenetics"
    || /phylogenetic/.test(String(plan?.intent ?? "").toLowerCase())) return "phylo";
  if (/blastn|blast|16s|ncbi/.test(toolText) || plan?.domain === "microbiome-16s"
    || /identify_taxa/.test(String(plan?.intent ?? "").toLowerCase())) return "16s";
  return "unknown";
}

// Provider identifiers come only from explicit keys in stored result/provenance
// JSON. A generic "id" or the AI job's own public id is never re-labelled as a
// provider job id.
function genuineProviderReference(row, keys) {
  for (const sourceName of ["result_json", "provenance_json"]) {
    const parsed = parseJson(row?.[sourceName]);
    if (!parsed || typeof parsed !== "object") continue;
    for (const key of keys) {
      const value = cleanText(parsed[key], 200);
      if (value && /^[A-Za-z0-9._-]+$/.test(value)) return value;
    }
  }
  return null;
}

function parseableNewick(text) {
  const source = cleanText(text, 4000);
  if (!source) return null;
  try {
    const root = parseNewick(source);
    return root ? root : null;
  } catch {
    return null;
  }
}

function bestMatch(candidates, predicate, preferPattern) {
  const matches = candidates.filter(predicate);
  return matches.find((item) => preferPattern?.test(String(item.name ?? ""))) ?? matches[0] ?? null;
}

const MICROBIOME_KINDS = new Set(["feature_table", "rep_seqs", "taxonomy", "qc", "alpha",
  "distance_matrix", "pcoa", "visualization", "qza_artifact", "denoising_stats"]);
const MICROBIOME_REASONS = Object.freeze({
  noInput: "No stored microbiome plan input was found; the original metadata and sample list are null.",
  noTable: "No stored feature-table artifact could be parsed; ASV counts and composition are null.",
  noTaxonomy: "No stored taxonomy artifact could be parsed; composition keeps every feature unclassified.",
  noDiversity: "No stored alpha/beta diversity artifact was found; diversity is null.",
  noPcoa: "No stored PCoA coordinate artifact was found; no ordination points are drawn.",
  noReport: "No stored microbiome report artifact was found; the report is null."
});

const STORED_KINDS = new Set(["alignment", "tree", "report", "log", ...PROTEIN_KINDS, ...MICROBIOME_KINDS]);

// The stored `kind` written by the workflow is authoritative: real Galaxy
// artifacts have extension-less names such as "MAFFT on dataset 1", which a
// filename classifier cannot recognise. Fall back to the filename only when
// no recognised stored kind exists, and always record which basis was used.
function classifyStoredArtifact(artifact) {
  const stored = typeof artifact?.kind === "string" ? artifact.kind.trim().toLowerCase() : "";
  if (STORED_KINDS.has(stored)) return { derived_kind: stored, classification_basis: "stored_kind" };
  return { derived_kind: classifyPhyloArtifact(artifact).kind, classification_basis: "filename" };
}

function buildPhyloEvidence(artifacts, reasons) {
  const classified = artifacts.map((artifact) => ({
    ...artifact,
    ...classifyStoredArtifact(artifact)
  }));

  const alignment = bestMatch(classified, (item) => item.derived_kind === "alignment", /mafft|align|aligned/i);
  const alignmentText = typeof alignment?.content === "string" && alignment.content.trim() ? alignment.content : null;
  if (!alignmentText) reasons.push(REASONS.noAlignment);

  const reportCandidates = classified.filter((item) => {
    if (item.derived_kind !== "report") return false;
    return parseIqtreeReport(item.content).available;
  });
  // Genuine names are extension-less ("IQ-TREE on dataset 1: Report and Final
  // Tree"); accept the hyphenated spelling as well as the compact one.
  const report = bestMatch(reportCandidates, () => true, /iq[\s-]?tree/i);
  const reportText = typeof report?.content === "string" && report.content.trim() ? report.content : null;
  if (!reportText) reasons.push(REASONS.noReport);
  const parsedReport = reportText ? parseIqtreeReport(reportText) : null;

  const treeCandidates = classified.filter((item) => item.derived_kind === "tree");
  const startingTrees = treeCandidates
    .filter((item) => /bionj|starting/i.test(String(item.name ?? "")))
    .map((item) => ({ name: item.name, sha256: item.sha256, bytes: item.bytes,
      derived_kind: item.derived_kind, classification_basis: item.classification_basis,
      source_role: "starting_tree_not_displayed", reason: REASONS.startingTreeNotDisplayed }));
  const finalTree = parsedReport?.final_tree ?? null;
  const displayCandidates = treeCandidates.filter((item) => !/bionj|starting/i.test(String(item.name ?? "")));
  let chosen = null;
  let treeSource = null;
  if (finalTree) {
    const identical = displayCandidates.find((item) => cleanText(item.content, 4000) === finalTree);
    if (identical) {
      chosen = { text: finalTree, artifact: identical };
      treeSource = "iqtree_report_final_tree_byte_identical_to_stored_artifact";
    }
  }
  if (!chosen) {
    const maxLikelihood = displayCandidates.find((item) => /maxlikelihood|max_likelihood|ml_tree/i.test(String(item.name ?? "")));
    if (maxLikelihood && parseableNewick(maxLikelihood.content)) {
      chosen = { text: cleanText(maxLikelihood.content, 4000), artifact: maxLikelihood };
      treeSource = "iqtree_maxlikelihood_artifact";
    }
  }
  if (!chosen && finalTree && parseableNewick(finalTree)) {
    chosen = { text: finalTree, artifact: null };
    treeSource = "iqtree_report_final_tree";
  }
  if (!chosen) {
    // Prefer an ML/treefile candidate over an unlabelled download; BIONJ and
    // other starting trees were already excluded from displayCandidates.
    const fallback = displayCandidates.find((item) => /maxlikelihood|ml|treefile|newick/i.test(String(item.name ?? ""))
      && parseableNewick(item.content))
      ?? displayCandidates.find((item) => parseableNewick(item.content));
    if (fallback) {
      chosen = { text: cleanText(fallback.content, 4000), artifact: fallback };
      treeSource = "stored_treefile_artifact";
    }
  }
  if (!chosen) reasons.push(REASONS.noTree);

  const metrics = { basis: "recomputed_from_original_stored_artifacts", alignment: null, tree: null };
  if (alignmentText) {
    try {
      metrics.alignment = computeAlignmentMetrics(alignmentText);
    } catch (error) {
      reasons.push(`alignment_metrics_recompute_failed: ${error?.message ?? error}`);
    }
  }
  if (chosen?.text) {
    const root = parseableNewick(chosen.text);
    if (root) {
      try {
        metrics.tree = computeTreeMetrics(root);
      } catch (error) {
        reasons.push(`tree_metrics_recompute_failed: ${error?.message ?? error}`);
      }
    }
  }

  return {
    alignment_text: alignmentText,
    alignment_artifact: alignment ? { name: alignment.name, sha256: alignment.sha256, bytes: alignment.bytes,
      derived_kind: alignment.derived_kind, classification_basis: alignment.classification_basis } : null,
    tree_newick: chosen?.text ?? null,
    tree_source: treeSource,
    tree_artifact: chosen?.artifact
      ? { name: chosen.artifact.name, sha256: chosen.artifact.sha256, bytes: chosen.artifact.bytes,
        derived_kind: chosen.artifact.derived_kind, classification_basis: chosen.artifact.classification_basis } : null,
    starting_trees: startingTrees,
    iqtree_report: reportText,
    iqtree_report_excerpt: reportText ? iqtreeReportExcerpt(reportText) : null,
    iqtree_report_artifact: report ? { name: report.name, sha256: report.sha256, bytes: report.bytes,
      derived_kind: report.derived_kind, classification_basis: report.classification_basis } : null,
    report_fields: {
      model: parsedReport?.model ?? null,
      log_likelihood: parsedReport?.log_likelihood ?? null,
      support: parsedReport?.support ?? null,
      support_settings: parsedReport?.support_settings ?? [],
      rooting_note: parsedReport?.rooting_note ?? null
    },
    metrics,
    sequence_identifiers: alignmentText ? firstTokenIdentifiers(alignmentText) : [],
    sequence_identifier_basis: alignmentText ? "first_token_of_stored_alignment_headers" : null
  };
}

// M7.13 protein evidence: every field comes from stored artifacts and job
// metadata. Missing optional values stay null with an explicit reason; no
// annotation is recomputed, re-fetched or invented on reopen.
function buildProteinEvidence(artifacts, jobs, plan, reasons, storedResult = null) {
  const byKind = (kind) => artifacts.find((item) => item.derived_kind === kind) ?? null;
  const inputArtifact = byKind("protein_input_fasta");
  const annotationArtifact = byKind("protein_annotation_json");
  const providerArtifact = byKind("protein_provider_json");
  const reportArtifact = byKind("protein_report");
  const summaryArtifact = byKind("protein_summary");
  const tsvArtifact = byKind("protein_annotations_tsv");
  const gffArtifact = byKind("protein_annotations_gff3");
  const inputText = typeof inputArtifact?.content === "string" && inputArtifact.content.trim()
    ? inputArtifact.content : null;
  const annotation = parseJson(annotationArtifact?.content);
  const provider = parseJson(providerArtifact?.content);
  const summary = parseJson(summaryArtifact?.content);
  const report = typeof reportArtifact?.content === "string" && reportArtifact.content.trim()
    ? reportArtifact.content : null;
  if (!inputText) reasons.push(PROTEIN_REASONS.noInput);
  if (!annotation) reasons.push(PROTEIN_REASONS.noAnnotation);
  if (!provider) reasons.push(PROTEIN_REASONS.noProvider);
  if (!report) reasons.push(PROTEIN_REASONS.noReport);
  if (!summary) reasons.push(PROTEIN_REASONS.noSummary);
  const jobReferences = jobs.map((job) => ({
    id: job.id, step_id: job.step_id, status: job.status, tool_id: job.tool_id,
    provider_job_id: job.provider_job_id, finished_at: job.finished_at
  }));
  const providerJobId = jobReferences.find((job) => job.provider_job_id)?.provider_job_id ?? null;
  const routeLabel = annotation?.route_label ?? provider?.route_label ?? null;
  const proteins = Array.isArray(annotation?.proteins) ? annotation.proteins : [];
  return {
    input_fasta: inputText,
    input_artifact: inputArtifact
      ? { name: inputArtifact.name, sha256: inputArtifact.sha256, bytes: inputArtifact.bytes,
        derived_kind: inputArtifact.derived_kind, classification_basis: inputArtifact.classification_basis }
      : null,
    sequence_identifiers: inputText
      ? firstTokenIdentifiers(inputText)
      : (Array.isArray(annotation?.input?.sequences) ? annotation.input.sequences.map((item) => item.id) : []),
    sequence_identifier_basis: inputText ? "first_token_of_stored_protein_fasta_headers" : "stored_annotation_input",
    md5: annotation?.input?.md5 ?? summary?.input?.md5 ?? null,
    route_label: routeLabel,
    route_requested: annotation?.requested_route ?? provider?.requested_route ?? null,
    original_execution_state: {
      // The stored RESULT is authoritative for terminal state; job rows are
      // the fallback for a run that never reached a result.
      run_status: annotation?.status ?? storedResult?.status
        ?? jobs.find((job) => job.step_id === "protein_run")?.status ?? jobs[0]?.status ?? null,
      provider_job_id: providerJobId,
      provider_job_state: annotation?.provider_state ?? storedResult?.provider_state
        ?? (providerJobId ? (jobs.find((job) => job.provider_job_id)?.status ?? null) : null),
      state_basis: (annotation || storedResult) ? "stored_protein_run_result_and_job_rows" : "stored_job_rows",
      error_code: annotation?.error_code ?? storedResult?.error_code ?? null,
      note: providerJobId ? null : "No executed provider job is recorded for this route; none was invented."
    },
    proteins: proteins.map((protein) => ({
      id: protein?.id ?? null,
      md5: protein?.md5 ?? null,
      length: protein?.length ?? protein?.annotation?.protein_length ?? null,
      status: protein?.status ?? null,
      reason: protein?.reason ?? null,
      features: protein?.annotation?.features ?? [],
      entries: protein?.annotation?.entries ?? [],
      sites: protein?.annotation?.sites ?? [],
      special_features: protein?.annotation?.special_features ?? [],
      go: protein?.annotation?.go ?? { terms: [], categories: {}, reasons: [PROTEIN_REASONS.noAnnotation] },
      pathways: protein?.annotation?.pathways ?? { items: [], reason: "No stored pathway evidence." },
      coverage: protein?.annotation?.coverage ?? null,
      counts: protein?.annotation?.counts ?? null,
      missing_field_reasons: protein?.annotation?.missing_field_reasons ?? []
    })),
    releases: annotation?.releases ?? provider?.releases ?? null,
    stored_annotation: annotation,
    stored_provider: provider,
    stored_summary: summary,
    report,
    artifacts: {
      tsv: tsvArtifact ? { name: tsvArtifact.name, sha256: tsvArtifact.sha256, bytes: tsvArtifact.bytes } : null,
      gff3: gffArtifact ? { name: gffArtifact.name, sha256: gffArtifact.sha256, bytes: gffArtifact.bytes } : null
    },
    plan: plan?.goal ? { objective: cleanText(plan.goal, 1000), workflow_type: plan.workflow_type ?? null } : null,
    job_references: jobReferences,
    basis: "original_stored_protein_run_artifacts",
    evidence_only: true,
    report_reason: report ? null : PROTEIN_REASONS.noReport
  };
}

// M7.14 evidence: everything is reparsed from ORIGINAL stored artifact content.
// Optional values stay null with an explicit reason; no statistic is recomputed
// from memory and no scientific claim is added on reopen.
function buildMicrobiomeEvidence(artifacts, jobs, plan, reasons, storedResult = null) {
  const byKind = (kind) => artifacts.find((artifact) => artifact.derived_kind === kind
    && typeof artifact.content === "string" && artifact.content.trim()) ?? null;
  const storedInput = plan?.input && typeof plan.input === "object" ? plan.input : null;
  if (!storedInput) reasons.push(MICROBIOME_REASONS.noInput);
  const metadataText = cleanText(storedInput?.metadata_text, 200_000);
  const tableText = byKind("feature_table")?.content ?? null;
  const table = tableText ? parseFeatureTable(tableText) : null;
  const repSeqText = byKind("rep_seqs")?.content ?? null;
  const repSeqs = repSeqText ? parseRepSeqsFasta(repSeqText) : null;
  const taxonomyText = byKind("taxonomy")?.content ?? null;
  const taxonomy = taxonomyText ? parseTaxonomyTsv(taxonomyText) : null;
  const alphaText = byKind("alpha")?.content ?? null;
  const alpha = alphaText ? parseAlphaDiversity(alphaText) : null;
  const distanceText = byKind("distance_matrix")?.content ?? null;
  const distance = distanceText ? parseDistanceMatrix(distanceText) : null;
  const pcoaText = byKind("pcoa")?.content ?? null;
  const pcoa = pcoaText ? parsePcoa(pcoaText) : null;
  const qcText = byKind("qc")?.content ?? null;
  const qc = qcText ? parseQcSummary(qcText) : null;
  if (!table?.available) reasons.push(MICROBIOME_REASONS.noTable);
  if (!taxonomy?.available) reasons.push(MICROBIOME_REASONS.noTaxonomy);
  if (!alpha?.available && !distance?.available) reasons.push(MICROBIOME_REASONS.noDiversity);
  if (!pcoa?.available) reasons.push(MICROBIOME_REASONS.noPcoa);
  const result = storedResult && typeof storedResult === "object" ? storedResult : null;
  const report = result?.report && typeof result.report === "string"
    ? result.report.slice(0, 100_000)
    : (byKind("report")?.content ?? null);
  if (!report) reasons.push(MICROBIOME_REASONS.noReport);
  const composition = aggregateByRank(table, taxonomy, { rank: storedResult?.composition?.rank ?? "phylum" });
  // A rarefied run shows its own stored values: Galaxy's diversity files and a
  // recomputation both use the full table and would silently switch method.
  // Older runs are rebuilt exactly as before.
  const isRarefied = (value) => value?.available && value.basis === RAREFIED_COUNTS_BASIS;
  const storedAlpha = isRarefied(result?.alpha) ? result.alpha : null;
  const storedBeta = isRarefied(result?.beta) ? result.beta : null;
  const storedPcoa = storedBeta && result.pcoa?.available ? result.pcoa : null;
  const effectiveDistance = storedBeta ?? (distance?.available ? distance : computeBrayCurtis(table));
  const effectivePcoa = storedPcoa ?? (pcoa?.available ? pcoa : (result?.pcoa ?? null));
  const providerJobIds = jobs.map((job) => job.provider_job_id).filter(Boolean);
  return {
    input: {
      mode: storedInput?.mode ?? null,
      source: storedInput?.source ?? null,
      metadata_text: metadataText,
      sample_ids: Array.isArray(storedInput?.sample_ids) ? storedInput.sample_ids.slice(0, 200) : [],
      sample_count: storedInput?.sample_count ?? null,
      filenames: storedInput?.filenames ?? null,
      input_sha256: result?.input_sha256 ?? plan?.input?.input_sha256 ?? null,
      metadata_sha256: result?.metadata_sha256 ?? null
    },
    params: storedInput && plan?.params ? plan.params : (result?.params ?? null),
    qc: qc ?? result?.qc ?? null,
    asv: table?.available ? {
      available: true,
      feature_count: table.feature_ids.length,
      sample_count: table.sample_ids.length,
      totals: table.totals,
      rep_seq_count: repSeqs?.records?.length ?? null,
      basis: "reparsed_from_original_stored_artifacts"
    } : (result?.asv ?? null),
    taxonomy: taxonomy?.available ? taxonomy : (result?.taxonomy ?? null),
    composition: composition.available ? composition : (result?.composition ?? null),
    alpha: storedAlpha ?? (alpha?.available ? alpha : (result?.alpha ?? null)),
    beta: effectiveDistance,
    pcoa: effectivePcoa,
    ordination: ordinationEvidence(artifacts, effectivePcoa,
      { visualizationTool: result?.tools?.pcoa?.id ?? null }),
    integrity: validateFeatureTableIntegrity({ table, repSeqs, taxonomy,
      metadata: { sample_ids: storedInput?.sample_ids ?? [] } }),
    releases: result?.classifier ?? (storedInput?.source?.checksums ?? null),
    classifier: result?.classifier ?? null,
    tools: result?.tools ?? null,
    original_execution_state: {
      run_status: result?.status ?? jobs.find((job) => job.step_id === "report")?.status ?? jobs[0]?.status ?? null,
      provider_job_ids: providerJobIds,
      state_basis: result ? "stored_microbiome_run_result_and_job_rows" : "stored_job_rows",
      error: result?.error ?? null,
      note: providerJobIds.length ? null : "No executed provider job is recorded for this run; none was invented."
    },
    report,
    artifacts: artifacts.filter((artifact) => MICROBIOME_KINDS.has(artifact.derived_kind))
      .map((artifact) => ({ name: artifact.name, derived_kind: artifact.derived_kind,
        sha256: artifact.sha256, bytes: artifact.bytes, checksum_match: artifact.checksum_match,
        classification_basis: artifact.classification_basis })),
    basis: "original_stored_microbiome_run_artifacts",
    evidence_only: true,
    report_reason: report ? null : MICROBIOME_REASONS.noReport
  };
}

export async function handleGetRecovery(request, env, runId, options = {}) {
  const db = getDb(env);
  if (!db) return errorResponse("AI database binding is unavailable.", 503, request);
  if (typeof runId !== "string" || !runId.startsWith("job_")) {
    return errorResponse("Invalid run id.", 400, request);
  }

  try {
    const jobRow = await getRow(db, SQL.getJob, [runId]);
    if (!jobRow) return errorResponse("Run not found.", 404, request);
    const planRow = await getRow(db, SQL.getPlan, [jobRow.plan_id]);
    const jobRows = await listRows(db, SQL.listJobsForPlan, [jobRow.plan_id]);
    // M7.16B: a microbiome recovery record contains the same scientific data
    // and artifact content as /result, so it needs the identical owner gate.
    // Legacy phylo/protein runs keep their existing behavior.
    const microbiomeRunRow = await getRow(db, SQL.getMicrobiomeRunByPublicId, [runId]);
    const earlyPlan = planRow ? parseJson(planRow.plan_json) : null;
    const earlyType = deriveWorkflowType(earlyPlan, jobRows.map((row) => ({ tool_id: row.tool_id })));
    if (microbiomeRunRow || earlyType === "microbiome") {
      const access = await authorizeMicrobiomeAccess(request, env, runId, options);
      if (access.response) return access.response;
    }
    const artifactRows = await listRows(db, SQL.listArtifactsForRun, [runId]);
    const proteinRunRow = await getRow(db, SQL.getProteinRunByPublicId, [runId]);
    const storedProteinResult = parseJson(proteinRunRow?.result_json);
    const reasons = [];

    const jobs = jobRows.map((row) => ({
      id: row.public_id,
      step_id: row.step_id ?? null,
      tool_id: row.tool_id ?? null,
      status: row.status ?? "unknown",
      backend: row.backend ?? null,
      execution_mode: row.execution_mode ?? "real",
      created_at: row.created_at ?? null,
      started_at: row.started_at ?? null,
      finished_at: row.finished_at ?? null,
      provider_job_id: genuineProviderReference(row, ["provider_job_id", "galaxy_job_id", "remote_job_id"]),
      history_id: genuineProviderReference(row, ["history_id", "provider_history_id"])
    }));

    const artifacts = [];
    for (const row of artifactRows) {
      const dto = toArtifactDto(row);
      const stored = typeof dto.sha256 === "string" ? dto.sha256.toLowerCase() : null;
      let checksumMatch = null;
      if (!stored || !/^[0-9a-f]{64}$/.test(stored)) {
        reasons.push(`${dto.name}: ${REASONS.noChecksum}`);
      } else {
        try {
          const computed = await hashInput(dto.content ?? "");
          checksumMatch = computed === stored;
          if (!checksumMatch) reasons.push(`${dto.name}: stored_sha256_does_not_match_stored_content`);
        } catch {
          reasons.push(`${dto.name}: ${REASONS.checksumUnavailable}`);
        }
      }
      artifacts.push({ ...dto, ...classifyStoredArtifact(dto), checksum_match: checksumMatch });
    }

    const plan = planRow ? parseJson(planRow.plan_json) : null;
    if (!plan) reasons.push(REASONS.noPlan);
    const storedValidation = parseJson(jobRow.validation_json);
    if (!storedValidation) reasons.push(REASONS.noStoredValidation);
    const provenance = parseJson(jobRow.provenance_json);
    if (!provenance) reasons.push(REASONS.noProvenance);

    const workflowType = deriveWorkflowType(plan, jobs);
    const phylo = workflowType === "phylo"
      ? buildPhyloEvidence(artifacts, reasons)
      : {
        alignment_text: null, tree_newick: null, tree_source: null, iqtree_report: null,
        iqtree_report_excerpt: null, starting_trees: [], metrics: { basis: null, alignment: null, tree: null },
        sequence_identifiers: [], sequence_identifier_basis: null,
        reason: "This stored run is not a phylogenetics run; no phylo fields are reconstructed."
      };
    const protein = workflowType === "protein"
      ? buildProteinEvidence(artifacts, jobs, plan, reasons, storedProteinResult)
      : {
        input_fasta: null, route_label: null, proteins: [], releases: null, report: null,
        original_execution_state: null,
        reason: "This stored run is not a protein annotation run; no protein fields are reconstructed."
      };
    const microbiome = workflowType === "microbiome"
      ? buildMicrobiomeEvidence(artifacts, jobs, plan, reasons, parseJson(jobRow.result_json))
      : {
        input: null, qc: null, asv: null, taxonomy: null, composition: null, alpha: null,
        beta: null, pcoa: null, ordination: null, releases: null, report: null,
        original_execution_state: null,
        reason: "This stored run is not a microbiome run; no microbiome fields are reconstructed."
      };

    const datasetIds = [];
    for (const job of jobRows) {
      const inputs = parseJson(job.inputs_json);
      if (typeof inputs?.dataset_id === "string" && !datasetIds.includes(inputs.dataset_id)) {
        datasetIds.push(inputs.dataset_id);
      }
    }

    return jsonResponse({
      run_id: runId,
      workflow_type: workflowType,
      workflow_type_basis: plan ? "stored_plan_steps_and_job_tool_ids" : "stored_job_tool_ids",
      status: jobRow.status ?? "unknown",
      created_at: jobRow.created_at ?? planRow?.created_at ?? null,
      finished_at: jobRow.finished_at ?? null,
      execution_mode: jobRow.execution_mode ?? "real",
      plan_id: jobRow.plan_id ?? null,
      input: {
        objective: cleanText(plan?.goal, 1000),
        dataset_ids: datasetIds,
        sequence_identifiers: workflowType === "protein" ? protein.sequence_identifiers
          : workflowType === "microbiome" ? (microbiome.input?.sample_ids ?? []) : phylo.sequence_identifiers,
        sequence_identifier_basis: workflowType === "protein" ? protein.sequence_identifier_basis
          : workflowType === "microbiome" ? "stored_microbiome_plan_sample_ids" : phylo.sequence_identifier_basis,
        source: plan ? "stored_plan_and_job_inputs" : null
      },
      params: {
        plan_steps: Array.isArray(plan?.steps)
          ? plan.steps.map((step) => ({ id: step?.id ?? null, tool_id: step?.tool_id ?? null, order: step?.order ?? null }))
          : null,
        job_params: jobRows.map((row) => ({ id: row.public_id, tool_id: row.tool_id ?? null, params: parseJson(row.params_json) })),
        source: plan ? "stored_plan_steps_and_job_params" : "stored_job_params"
      },
      jobs,
      artifacts,
      provenance,
      validation: storedValidation,
      validation_source: storedValidation ? "stored_validation_json" : null,
      validation_reason: storedValidation ? null : REASONS.noStoredValidation,
      phylo,
      protein,
      microbiome,
      recovery_basis: "original_stored_ai_run_record",
      evidence_only: true,
      unavailable_reasons: reasons,
      report_url: `/api/ai/runs/${runId}/report`,
      provenance_url: `/api/ai/runs/${runId}/provenance`
    }, 200, request);
  } catch {
    return errorResponse("Could not read the run recovery record.", 500, request);
  }
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const rejected = requireMethod(request, "GET", "GET, OPTIONS");
  if (rejected) return rejected;
  // Recovery contains the same scientific content as /result; gate first.
  const access = await authorizeRunAccess(request, env, params?.id);
  if (access.response) return access.response;
  return handleGetRecovery(request, env, params?.id);
}
