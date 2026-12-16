// M7.22b workflow journey DTO. PURE builder: no I/O, no fetch, no database,
// no clock, no randomness. Every value comes from data the handler has already
// fetched and authorized. No model-authored text, secret, owner digest, raw
// sequence byte, storage reference or file hash is ever placed in the output.

export const WORKFLOW_VERSION = "1.0.0-m7.22b";
export const PUBLIC_DEMO_RUN_ID = "job_a8817e35d7534d98";

export const STEP_IDS = Object.freeze([
  "project", "dataset", "question", "plan", "review_approval",
  "execution", "results", "recovery"
]);

const MAX_TEXT = 800;
const MAX_SHORT = 300;
const MAX_NOTICE = 20;
const MAX_ROWS = 200;
const MAX_HINTS = 10;

// Route strings mirrored one-for-one from web-platform/worker.js ROUTES.
// A hint is never invented: each is a real static or dynamic Worker route.
export const ROUTE = Object.freeze({
  workflow: "/api/workflow",
  workspaceProjects: "/api/workspace/projects",
  workspaceProjectDatasets: "/api/workspace/projects/:id/datasets",
  workspaceRun: "/api/workspace/runs/:id",
  workspaceRunReport: "/api/workspace/runs/:id/report",
  workspaceRunProvenance: "/api/workspace/runs/:id/provenance",
  workspaceRunArtifacts: "/api/workspace/runs/:id/artifacts",
  researchContext: "/api/assistant/context",
  researchQuestions: "/api/assistant/questions",
  researchPlans: "/api/assistant/plans",
  researchInterpret: "/api/assistant/interpret",
  orchestrationStatus: "/api/assistant/orchestration/status",
  toolsCatalog: "/api/tools/catalog",
  aiRequests: "/api/ai/requests",
  aiPlanApprove: "/api/ai/plans/:id/approve",
  aiRun: "/api/ai/runs/:id",
  aiRunRecovery: "/api/ai/runs/:id/recovery",
  aiRunReport: "/api/ai/runs/:id/report",
  microbiomeResult: "/api/ai/workflows/microbiome/result",
  providers: "/api/providers",
  providerConsent: "/api/providers/consent"
});

const VALIDATION_STATES = new Set(["unvalidated", "pending", "passed", "warn", "failed"]);

const DETERMINISTIC_NOTICE =
  "Deterministic project guidance still works while model generation is unavailable.";
const NO_BYTES_NOTICE =
  "Registering a dataset records metadata only: no sequence bytes are stored here, and nothing is uploaded, processed or given a passing result by this endpoint.";
const PROPOSAL_NOTICE =
  "Assistant and orchestration plans are proposals only (submitted:false). Nothing is submitted, approved or executed by this journey.";
const RESULT_NOTICE =
  "A result link is not a fresh result. Studio verifies the stored result through the existing result endpoint before showing it.";
const ASSOCIATION_NOTICE =
  "Association and comparative-abundance questions are not identification/BLASTN plans; identification tools cannot answer them.";
const NO_EXECUTION_NOTICE =
  "No job is submitted, queued or run here; this endpoint reports no progress and no finished state.";

function text(value, max = MAX_TEXT) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

function strings(value, max = MAX_NOTICE, itemMax = MAX_TEXT) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const result = [];
  for (const item of value) {
    const clean = text(item, itemMax);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
    if (result.length === max) break;
  }
  return result;
}

function rows(value, max = MAX_ROWS, requestedId = null) {
  if (!Array.isArray(value)) return [];
  const bounded = value.slice(0, max);
  if (!requestedId || bounded.some((row) => text(row?.id, MAX_SHORT) === requestedId)) return bounded;

  // Keep the response bounded while preserving a valid, already-authorized
  // selection from beyond the default window. The requested row replaces only
  // the last slot; unrequested projects/records remain outside the DTO.
  const selected = value.find((row) => text(row?.id, MAX_SHORT) === requestedId);
  if (!selected) return bounded;
  return [...bounded.slice(0, Math.max(0, max - 1)), selected];
}

function count(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function rowText(value, max = MAX_SHORT) {
  return value === null || value === undefined ? null : text(value, max);
}

function makeStep(id, title, fields) {
  return {
    id,
    title: text(title, MAX_SHORT),
    state: fields.state,
    why: text(fields.why, MAX_TEXT),
    what_you_need: text(fields.what_you_need, MAX_TEXT),
    uses: fields.uses,
    available: fields.available === true,
    requires_approval: fields.requires_approval === true,
    expected_result: text(fields.expected_result, MAX_TEXT),
    next_action: text(fields.next_action, MAX_TEXT),
    api_hints: strings(fields.api_hints, MAX_HINTS, MAX_SHORT)
  };
}

function projectView(row) {
  if (!row || typeof row !== "object") return null;
  const id = text(row.id, MAX_SHORT);
  if (!id) return null;
  return {
    id,
    name: text(row.name, MAX_SHORT) || "Project",
    scientific_objective: rowText(row.scientific_objective, 2000),
    status: text(row.status, 80) || "active",
    dataset_count: count(row.dataset_count),
    run_count: count(row.run_count)
  };
}

function projectSummary(row) {
  if (!row || typeof row !== "object") return null;
  const id = text(row.id, MAX_SHORT);
  if (!id) return null;
  return {
    id,
    name: text(row.name, MAX_SHORT) || "Project",
    status: text(row.status, 80) || "active",
    dataset_count: count(row.dataset_count),
    run_count: count(row.run_count)
  };
}

function datasetView(row) {
  const state = VALIDATION_STATES.has(row?.validation_state) ? row.validation_state : "unvalidated";
  return {
    id: text(row?.id, MAX_SHORT),
    filename: text(row?.filename, MAX_SHORT) || "dataset",
    file_format: rowText(row?.file_format, 80),
    // Copied from the stored row; never upgraded to a success claim.
    validation_state: state,
    size_bytes: count(row?.size_bytes),
    source: rowText(row?.source, MAX_SHORT),
    availability: "metadata_only",
    storage_policy: "metadata-only"
  };
}

function runView(row) {
  return {
    id: text(row?.id, MAX_SHORT),
    workflow_id: text(row?.workflow_id, MAX_SHORT),
    state: text(row?.state, 80) || "draft",
    execution_mode: text(row?.execution_mode, 40) || "real"
  };
}

/**
 * Build a bounded, deterministic researcher journey from already-authorized
 * inputs. The function never performs I/O and never invents a provider, a
 * result, a plan or a route.
 */
export function buildWorkflowJourney(input = {}) {
  const access = input.ownerKind === "human_session" ? "human_session" : "operator_token";
  const generatedAt = text(input.generatedAt, 60) || new Date(0).toISOString();
  const executionMode = text(input.executionMode, 40) || "real";

  const requestedDataset = text(input.requestedDataset, MAX_SHORT);
  const requestedRun = text(input.requestedRun, MAX_SHORT);

  const project = projectView(input.project);
  const projects = rows(input.projects).map(projectSummary).filter(Boolean);
  const datasets = rows(input.datasets, MAX_ROWS, requestedDataset).map(datasetView);
  const runs = rows(input.runs, MAX_ROWS, requestedRun).map(runView);

  // ------------------------------------------------------------ real AI state
  const status = input.aiStatus && typeof input.aiStatus === "object" ? input.aiStatus : {};
  const aiReason = text(status.reason, MAX_SHORT) || "provider_status_unavailable";
  const aiDetail = text(status.detail, MAX_SHORT);
  // A labelled test double can never be presented as real provider availability.
  const aiAvailable = status.available === true && status.test_double !== true;
  const ai = {
    available: aiAvailable,
    reason: aiAvailable ? null : aiReason,
    generated: false,
    notice: aiAvailable
      ? "Availability comes only from the existing verified status endpoint. This journey generates no model text."
      : `Model generation is unavailable (${aiReason}${aiDetail ? `, ${aiDetail}` : ""}). ${DETERMINISTIC_NOTICE} No text was generated and nothing was simulated.`
  };

  // ------------------------------------------------- real provider flags only
  const providers = rows(input.providers, 10).map((entry) => ({
    id: text(entry?.id, 80),
    enabled: entry?.enabled === true,
    // Dependencies and credentials are not verified by this read-only surface.
    available: false
  })).filter((entry) => entry.id);
  const enabledIds = providers.filter((entry) => entry.enabled).map((entry) => entry.id);
  const execution = {
    available: false,
    reason: enabledIds.length === 0 ? "no_enabled_execution_provider" : "dependencies_not_verified",
    providers,
    notice: enabledIds.length === 0
      ? `No execution provider flag is enabled (checked: ${providers.map((entry) => entry.id).join(", ") || "none"}). ${NO_EXECUTION_NOTICE}`
      : `Provider flags are enabled, but this read-only endpoint verifies no credential or dependency, so no execution is claimed. ${NO_EXECUTION_NOTICE}`
  };

  const approval = {
    available: true,
    endpoint_hint: ROUTE.aiPlanApprove,
    consent_endpoint: ROUTE.providerConsent,
    requires_explicit_action: true,
    notice: "Assistant and orchestration plans are proposals only (submitted:false) and cannot be approved directly. To obtain an executable plan you must supply real input data through "
      + `${ROUTE.aiRequests} before approving through the existing plan approval UI. Nothing is submitted automatically; external egress needs separate, scoped consent.`
  };

  const ownedRunIds = new Set(runs.map((run) => run.id));
  const selectedRun = requestedRun
    ? (runs.find((run) => run.id === requestedRun) ?? null)
    : (runs[0] ?? null);
  const workspaceRunId = selectedRun && /^run_[0-9a-f]{16}$/.test(selectedRun.id)
    ? selectedRun.id
    : null;
  const studioRunId = selectedRun && /^job_[0-9a-f]{16}$/.test(selectedRun.id)
    ? selectedRun.id
    : null;
  // Workspace run_ records and legacy job_ Results Studio records are distinct
  // resources. Only an exact id in this owner's authorized run list can be used.
  const resultRunId = studioRunId || (!selectedRun && runs.length === 0 ? PUBLIC_DEMO_RUN_ID : null);
  const isDemoRun = resultRunId === PUBLIC_DEMO_RUN_ID;
  const results = {
    state: workspaceRunId ? "inspect_workspace_run" : (resultRunId ? "verify_with_studio" : "needs_selection"),
    studio_url: resultRunId
      ? `microbiome-studio.html?run_id=${encodeURIComponent(resultRunId)}`
      : null,
    workspace_run_id: workspaceRunId,
    workspace_run_url: workspaceRunId
      ? ROUTE.workspaceRun.replace(":id", encodeURIComponent(workspaceRunId))
      : null,
    endpoint_hint: studioRunId
      ? `${ROUTE.microbiomeResult}?run_id=${encodeURIComponent(studioRunId)}`
      : (workspaceRunId
        ? ROUTE.workspaceRun.replace(":id", encodeURIComponent(workspaceRunId))
        : (isDemoRun ? `${ROUTE.microbiomeResult}?run_id=${encodeURIComponent(resultRunId)}` : null)),
    public_demo_run_id: PUBLIC_DEMO_RUN_ID,
    note: RESULT_NOTICE + (workspaceRunId
      ? ` The selected id ${workspaceRunId} is a project-level workspace record, not a Results Studio job_ result. Inspect its authenticated run detail, report, provenance and artifacts; no Studio result is inferred.`
      : isDemoRun
        ? " The run shown is a labelled public demonstration run; it is not a new result for your project."
        : studioRunId
          ? " The job_ result id is present in your owned run records; no fresh execution was triggered here."
          : " No matching owned run record was found for this selection. No unrelated run or demonstration result was substituted.")
  };

  // -------------------------------------------------------------------- steps
  const hasProject = Boolean(project);
  const datasetFound = !requestedDataset || datasets.some((dataset) => dataset.id === requestedDataset);
  const hasDataset = datasets.length > 0 && datasetFound;
  const runFound = !requestedRun || ownedRunIds.has(requestedRun);
  const hasRun = Boolean(selectedRun) && runFound;
  const human = access === "human_session";

  const steps = [
    makeStep("project", "Choose a project", {
      state: hasProject ? "complete" : "needs_input",
      why: "A project ties every dataset and run to one research objective so you can trace any later evidence back to the right study.",
      what_you_need: "An existing project in your workspace (a proj_ id), or create one first.",
      uses: ROUTE.workflow,
      available: true,
      expected_result: "A bounded project summary with the real number of registered datasets and runs.",
      next_action: hasProject
        ? "Keep this project selected for the following steps."
        : "Create or select a project through the workspace project endpoint.",
      api_hints: [ROUTE.workspaceProjects, ROUTE.workflow]
    }),
    makeStep("dataset", "Register dataset metadata", {
      state: !hasProject ? "needs_input" : (datasets.length === 0 ? "needs_input" : (datasetFound ? "ready" : "needs_input")),
      why: "Registration records metadata only. No sequence bytes are stored here, so the validation state is copied from the stored record and never upgraded.",
      what_you_need: "A dataset id registered in this project, with its real validation state (unvalidated, pending, passed, warn or failed).",
      uses: ROUTE.workspaceProjectDatasets,
      available: true,
      expected_result: "A metadata-only dataset entry you can reference in a question or a proposal.",
      next_action: hasProject
        ? "Select a registered dataset or register new metadata; no file upload happens here."
        : "Select a project before working with datasets.",
      api_hints: [ROUTE.workspaceProjectDatasets, ROUTE.workflow]
    }),
    makeStep("question", "Ask a research question", {
      state: human ? "ready" : "unavailable",
      why: "A deterministic question brief classifies your intent without a model and shows which information is still missing.",
      what_you_need: human
        ? "A short research question, plus a project if you want project facts included."
        : "A verified sign-in; the question endpoint is not available to an automated token.",
      uses: ROUTE.researchQuestions,
      available: human,
      expected_result: "A deterministic question kind, a missing-information list and clarifying questions; no scientific value is inferred.",
      next_action: human
        ? "Send your question to the question endpoint; association and comparative-abundance wording is not an identification request."
        : "Sign in with a verified human session before using the question endpoint.",
      api_hints: [ROUTE.researchQuestions, ROUTE.researchContext]
    }),
    makeStep("plan", "Review a proposed approach", {
      state: hasProject && hasDataset ? "ready" : "needs_input",
      why: "A plan is only a proposal built from the real tool catalog. It names required inputs, missing metadata, actual tool availability, parameters, expected outputs and scientific limitations. "
        + ASSOCIATION_NOTICE,
      what_you_need: "An owned project, a registered dataset and a specific question. Group labels, per-feature abundance tables and outcomes must come from you; none are invented.",
      uses: ROUTE.researchPlans,
      available: true,
      expected_result: "A deterministic proposal with required inputs and catalog-backed steps, or an honest blocked status; this journey does not generate a plan and submits nothing.",
      next_action: hasProject && hasDataset
        ? "Request a plan from the plan endpoint and read its limitations before acting."
        : "Provide a project and a dataset before requesting a plan.",
      api_hints: [ROUTE.researchPlans, ROUTE.toolsCatalog, ROUTE.aiRequests]
    }),
    makeStep("review_approval", "Approve explicitly", {
      state: "requires_approval",
      why: "Approval is the only way a proposal becomes executable, and it must be an explicit action by a person.",
      what_you_need: "A real executable plan created from genuine inputs through the request endpoint, plus separate scoped consent for any external transfer.",
      uses: ROUTE.aiPlanApprove,
      available: true,
      requires_approval: true,
      expected_result: "An explicitly approved executable plan; assistant and orchestration proposals stay unsubmitted and cannot be approved directly.",
      next_action: `Create an executable plan with real inputs via ${ROUTE.aiRequests}, then approve it through the existing plan approval UI.`,
      api_hints: [ROUTE.aiRequests, ROUTE.aiPlanApprove, ROUTE.providerConsent]
    }),
    makeStep("execution", "Run an approved plan", {
      state: "unavailable",
      why: "Execution needs a real enabled provider and verified dependencies. None is enabled or verified by this read-only journey.",
      what_you_need: "An enabled execution provider with verified configuration, and an approved plan backed by real data.",
      uses: ROUTE.aiRun,
      available: false,
      expected_result: `No execution from this endpoint. ${NO_EXECUTION_NOTICE}`,
      next_action: "Check the real provider configuration; this journey cannot enable providers or submit work.",
      api_hints: [ROUTE.providers, ROUTE.aiRun, ROUTE.orchestrationStatus]
    }),
    makeStep("results", workspaceRunId ? "Inspect project run record" : "Verify results in Studio", {
      state: workspaceRunId ? "ready" : (resultRunId ? "verify_with_studio" : "needs_input"),
      why: workspaceRunId
        ? "A workspace run_ record is the project-level workflow record. It has its own owner-gated detail, report, provenance and artifact endpoints; it is not a legacy job_ result."
        : "A Results Studio view is available only for an owned job_ result or the explicitly labelled public demonstration. A link on its own is not a new result.",
      what_you_need: workspaceRunId
        ? "The owned project-level run id; inspect its real state and any stored report/provenance/artifacts."
        : "A real owned job_ result id, or use the clearly labelled public demonstration to inspect the Studio interface.",
      uses: workspaceRunId ? ROUTE.workspaceRun : ROUTE.microbiomeResult,
      available: Boolean(workspaceRunId || resultRunId),
      expected_result: workspaceRunId
        ? "The stored workspace run state and any available report, provenance or artifacts; no execution or retry is triggered."
        : "A Studio view of a stored result after verification; no fresh execution is implied by this journey.",
      next_action: workspaceRunId
        ? "Open the project run detail in this Workbench and inspect its stored evidence. This does not resume or re-run the workflow."
        : resultRunId
          ? "Open Studio with the job_ result id and verify the stored result through the result endpoint."
          : "Select an owned run record. A workspace run_ id is not a Studio job_ result id.",
      api_hints: workspaceRunId
        ? [ROUTE.workspaceRun, ROUTE.workspaceRunReport, ROUTE.workspaceRunProvenance, ROUTE.workspaceRunArtifacts]
        : [ROUTE.microbiomeResult, ROUTE.researchInterpret]
    }),
    makeStep("recovery", workspaceRunId ? "Inspect an interrupted workspace run" : "Recover an AI job run", {
      state: hasRun ? "ready" : "needs_input",
      why: workspaceRunId
        ? "Workspace run_ records use the project workflow lifecycle and are inspected through the workspace detail/report/provenance/artifact routes. The legacy AI recovery endpoint accepts job_ ids only."
        : "Legacy AI job recovery examines an owned job_ record after an interruption; it cannot invent a result that was never stored.",
      what_you_need: workspaceRunId
        ? "An owned run_ id with its persisted project-level state."
        : "An owned job_ id with a real recorded state.",
      uses: workspaceRunId ? ROUTE.workspaceRun : ROUTE.aiRunRecovery,
      available: hasRun,
      expected_result: workspaceRunId
        ? "The actual workspace run detail plus any stored report, provenance and artifacts; no retry is triggered."
        : "A recovery view grounded in the stored AI job; no result is fabricated.",
      next_action: workspaceRunId
        ? "Inspect the owner-gated workspace run detail, report, provenance and artifacts. This is read-only and does not resume execution."
        : hasRun
          ? "Request recovery for the owned AI job and inspect its reported state and report."
          : "Select a project with a registered run first.",
      api_hints: workspaceRunId
        ? [ROUTE.workspaceRun, ROUTE.workspaceRunReport, ROUTE.workspaceRunProvenance, ROUTE.workspaceRunArtifacts]
        : [ROUTE.aiRunRecovery, ROUTE.aiRunReport]
    })    })
  ];

  const notice = strings([
    DETERMINISTIC_NOTICE,
    NO_BYTES_NOTICE,
    PROPOSAL_NOTICE,
    RESULT_NOTICE,
    ASSOCIATION_NOTICE,
    ai.notice,
    execution.notice,
    approval.notice,
    "Counts come only from owner-scoped workspace metadata; nothing is inferred from a question or a link.",
    ...(input.notice ?? [])
  ], MAX_NOTICE, MAX_TEXT);

  const limitations = strings([
    "No dataset bytes are stored by registration, so validation state is a stored label, not proof that a file was processed.",
    "No statistical test is run by this journey. Group labels, an outcome and a per-feature abundance table must come from real data.",
    "Association and comparative-abundance questions are not identification/BLASTN plans; no identification claim is made for them.",
    "No provider was contacted, no model text was generated and no job was submitted by this read-only endpoint.",
    "A stored result is descriptive evidence with its own limitations; it is not a new analysis or a significance claim.",
    ...(input.limitations ?? [])
  ], MAX_NOTICE, MAX_TEXT);

  return {
    workflow_version: WORKFLOW_VERSION,
    generated_at: generatedAt,
    execution_mode: executionMode,
    access,
    notice,
    project,
    projects,
    datasets,
    runs,
    ai,
    execution,
    approval,
    results,
    steps,
    limitations
  };
}
