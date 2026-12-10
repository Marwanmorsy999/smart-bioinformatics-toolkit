// Pure account-context selection helpers for the Research Assistant autopilot.
// This module makes conservative defaults from already server-verified DTOs;
// it never resolves storage references, reads file bytes or starts a workflow.

export const PROJECT_ID_PATTERN = /^proj_(?:[0-9a-f]{16}|local_[A-Za-z0-9_-]{1,128})$/;
export const DATASET_ID_PATTERN = /^ds_(?:[0-9a-f]{16}|local_[A-Za-z0-9_-]{1,128})$/;

function statusOf(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isArchived(project) {
  return statusOf(project?.status) === "archived";
}

/**
 * Choose a project only when the researcher already selected it, or when the
 * account has exactly one plausible active project. Ambiguous project lists
 * return null rather than silently selecting an arbitrary study.
 */
export function chooseDefaultProject(projects, preferredProjectId = null) {
  const owned = (Array.isArray(projects) ? projects : [])
    .filter((project) => project && PROJECT_ID_PATTERN.test(String(project.id ?? project.public_id ?? "")));
  const preferred = owned.find((project) => (project.id ?? project.public_id) === preferredProjectId);
  if (preferred) return preferred;

  const active = owned.filter((project) => statusOf(project.status) === "active");
  if (active.length === 1) return active[0];
  if (active.length > 1) return null;

  const notArchived = owned.filter((project) => !isArchived(project));
  return notArchived.length === 1 ? notArchived[0] : null;
}

function validationRank(dataset) {
  const status = statusOf(dataset?.validation_state);
  if (["passed", "pass", "valid", "validated", "ready", "succeeded", "success"].includes(status)) return 3;
  if (["warn", "warning", "partial"].includes(status)) return 1;
  return 0;
}

function timestampOf(dataset) {
  const value = dataset?.uploaded_at ?? dataset?.created_at ?? "";
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Keep the researcher's valid current choice; otherwise prefer the most
 * recently recorded validated dataset. The return value is a metadata DTO,
 * not a byte handle or proof of storage availability.
 */
export function chooseDefaultDataset(datasets, preferredDatasetId = null) {
  const registered = (Array.isArray(datasets) ? datasets : [])
    .filter((dataset) => dataset && DATASET_ID_PATTERN.test(String(dataset.id ?? dataset.public_id ?? "")) && dataset.is_demo !== true);
  const preferred = registered.find((dataset) => (dataset.id ?? dataset.public_id) === preferredDatasetId);
  if (preferred) return preferred;
  if (!registered.length) return null;

  return [...registered].sort((left, right) =>
    validationRank(right) - validationRank(left)
    || Number(right.fasta_text_present === true) - Number(left.fasta_text_present === true)
    || timestampOf(right) - timestampOf(left)
    || String(left.id ?? left.public_id).localeCompare(String(right.id ?? right.public_id))
  )[0] ?? null;
}

/**
 * Produce a single, metadata-aware prompt for the existing orchestration
 * endpoint. The server still validates the project, dataset and tool catalog.
 * No sequence, file bytes, credentials or private identifiers are embedded.
 */
export function buildAutomaticPlanQuestion({ project = null, dataset = null } = {}) {
  const hasProject = Boolean(project && PROJECT_ID_PATTERN.test(String(project.id ?? project.public_id ?? "")));
  const hasDataset = Boolean(dataset && DATASET_ID_PATTERN.test(String(dataset.id ?? dataset.public_id ?? "")));
  const bytesAvailable = hasDataset && dataset.fasta_text_present === true;
  const datasetNote = !hasDataset
    ? "No registered dataset was selected."
    : bytesAvailable
      ? "The server reports that FASTA text is present for the selected dataset; this is not consent for external egress or a long-running job."
      : "The selected dataset record is metadata-only: no file bytes are exposed by this context, so do not claim the data can be executed as-is.";

  return [
    "Recommend the single best next research analysis for my selected project.",
    hasProject
      ? "Use the owner-scoped project objective and metadata supplied by the server."
      : "The project context is not yet available; state what is needed.",
    hasDataset
      ? "Use the selected registered dataset metadata supplied by the server, but do not infer contents or measurements."
      : "No dataset is selected; recommend only a project-level next step or ask for one essential input.",
    datasetNote,
    "Choose only capabilities that the live site catalog marks available. Prefer the least-complex suitable local or Worker analysis.",
    "Do not invent sequence counts, sample counts, quality values, database releases, tool availability, results or citations.",
    "Identify the exact missing prerequisites and limitations. Ask at most one essential clarifying question.",
    "Flag external data transfer, paid/resource-intensive compute and long-running work for explicit approval and any required separate consent.",
    "This is a recommendation only: do not submit, execute, approve or grant consent."
  ].join(" ");
}
