// M7.22A research workbench — pure, DOM-free helpers.
//
// This module is shared by the browser controller (workbench.js) and the
// node:test suite (tests/workbench.test.mjs). It deliberately contains no DOM,
// no fetch and no localStorage access: every function is deterministic given
// its arguments. The validation rules mirror the authoritative server helpers
// in functions/api/workspace/_lib.js; they are a UI mirror, not a second
// authority. The server always re-validates in server mode.

export const LOCAL_KEY = "m74_workspace_local_v1";
export const SAMPLE_LABEL = "SAMPLE / PRECOMPUTED";
export const SAMPLE_DISCLAIMER =
  "Fixed sample data for interface development only. This is NOT a newly executed analysis, " +
  "NOT a scientific result, and no bytes, jobs or provider references were created.";

// The 11 authoritative run states. This is a display legend, not a transition
// map; the only transition map lives in functions/api/workspace/_lib.js.
export const RUN_STATES = Object.freeze([
  "draft", "planned", "awaiting_approval", "queued", "running",
  "execution_completed", "artifact_retrieval", "validation", "succeeded", "failed", "cancelled"
]);

export const ATTENTION_STATES = Object.freeze(["awaiting_approval", "failed", "cancelled"]);
export const PLANNING_STATES = Object.freeze(["draft", "planned"]);
export const POST_APPROVAL_STATES = Object.freeze([
  "queued", "running", "execution_completed", "artifact_retrieval", "validation", "succeeded"
]);
export const ACTIVE_EXECUTION_STATES = Object.freeze([
  "running", "execution_completed", "artifact_retrieval", "validation"
]);
export const PROJECT_STATUSES = Object.freeze(["active", "archived"]);
export const VALIDATION_STATES = Object.freeze(["unvalidated", "pending", "passed", "warn", "failed"]);
export const WORKSPACE_VIEWS = Object.freeze([
  "overview", "datasets", "analyses", "plans", "assistant", "results", "activity"
]);

export const PROJECT_ID_PATTERN = /^proj_(?:[0-9a-f]{16}|local_[A-Za-z0-9_-]+)$/;
export const DATASET_ID_PATTERN = /^ds_(?:[0-9a-f]{16}|local_[A-Za-z0-9_-]+)$/;
export const PLAN_ID_PATTERN = /^plan_[A-Za-z0-9_-]+$/;
// The Results Studio accepts only this exact reference form. A workspace
// `run_...` id is deliberately NOT a studio reference.
export const STUDIO_RUN_ID_PATTERN = /^job_[0-9a-f]{16}$/;
export const WORKSPACE_RUN_ID_PATTERN = /^run_(?:[0-9a-f]{16}|local_[A-Za-z0-9_-]+)$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function emptyLocalState() {
  return { projects: [], datasets: [], runs: [] };
}

/** Read a local metadata snapshot without trusting unexpected fields. */
export function normalizeLocalState(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = raw ? JSON.parse(raw) : null; } catch { return emptyLocalState(); }
  }
  if (!parsed || typeof parsed !== "object") return emptyLocalState();
  return {
    projects: Array.isArray(parsed.projects) ? parsed.projects.filter((item) => item && typeof item === "object") : [],
    datasets: Array.isArray(parsed.datasets) ? parsed.datasets.filter((item) => item && typeof item === "object") : [],
    runs: Array.isArray(parsed.runs) ? parsed.runs.filter((item) => item && typeof item === "object") : []
  };
}

export function localId(prefix, { now = Date.now(), random = Math.random } = {}) {
  return `${prefix}_local_${now.toString(36)}${String(random()).slice(2, 8)}`;
}

export function nowIso({ now = Date.now() } = {}) {
  return new Date(now).toISOString();
}

/** UI mirror of validateProjectCreate() in functions/api/workspace/_lib.js. */
export function validateProjectCreate(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "Request body must be an object." };
  }
  if (typeof payload.name === "string" && payload.name.length > 200) {
    return { error: "name is too long (200 character limit)." };
  }
  if (typeof payload.description === "string" && payload.description.length > 2000) {
    return { error: "description is too long (2000 character limit)." };
  }
  if (typeof payload.scientific_objective === "string" && payload.scientific_objective.length > 2000) {
    return { error: "scientific_objective is too long (2000 character limit)." };
  }
  const name = text(payload.name, 200);
  if (!name) return { error: "name is required (max 200 characters)." };
  const status = text(payload.status, 40) || "active";
  if (!PROJECT_STATUSES.includes(status)) return { error: "status must be 'active' or 'archived'." };
  return {
    error: null,
    value: {
      name,
      description: text(payload.description, 2000),
      scientific_objective: text(payload.scientific_objective, 2000),
      status
    }
  };
}

/** UI mirror of validateProjectPatch() in functions/api/workspace/_lib.js. */
export function validateProjectPatch(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "Request body must be an object." };
  }
  if ((typeof payload.name === "string" && payload.name.length > 200)
    || (typeof payload.description === "string" && payload.description.length > 2000)
    || (typeof payload.scientific_objective === "string" && payload.scientific_objective.length > 2000)) {
    return { error: "A project field exceeds its length limit." };
  }
  const value = {};
  if (Object.hasOwn(payload, "name")) {
    value.name = text(payload.name, 200);
    if (!value.name) return { error: "name must not be empty." };
  }
  if (Object.hasOwn(payload, "description")) value.description = text(payload.description, 2000);
  if (Object.hasOwn(payload, "scientific_objective")) value.scientific_objective = text(payload.scientific_objective, 2000);
  if (Object.hasOwn(payload, "status")) {
    value.status = text(payload.status, 40);
    if (!PROJECT_STATUSES.includes(value.status)) return { error: "status must be 'active' or 'archived'." };
  }
  if (Object.keys(value).length === 0) return { error: "No editable project fields were supplied." };
  return { error: null, value };
}

const FORBIDDEN_URL_KEYS = new Set(["url", "download_url", "public_url", "href", "link", "uri", "artifact_url"]);

/** UI mirror of validateDatasetCreate() in functions/api/workspace/_lib.js. */
export function validateDatasetCreate(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "Request body must be an object." };
  }
  if (Object.keys(payload).some((key) => FORBIDDEN_URL_KEYS.has(key.toLowerCase()))) {
    return { error: "Public URL fields are not accepted; dataset bytes are not uploaded." };
  }
  const filename = text(payload.filename, 200);
  if (!filename || filename.includes("/") || filename.includes("\\")) {
    return { error: "filename is required and must not contain path separators." };
  }
  const sha256 = text(payload.sha256, 64);
  if (!SHA256_PATTERN.test(sha256)) return { error: "sha256 must be 64 lowercase hex characters." };
  const sizeBytes = payload.size_bytes;
  if (!Number.isInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > 1e12) {
    return { error: "size_bytes must be a non-negative integer." };
  }
  const validationState = text(payload.validation_state, 40) || "unvalidated";
  if (!VALIDATION_STATES.includes(validationState)) return { error: "validation_state is invalid." };
  const providerHistoryRef = text(payload.provider_history_ref, 300);
  if (providerHistoryRef && /^https?:\/\//i.test(providerHistoryRef)) {
    return { error: "provider_history_ref must be a reference, not a public URL." };
  }
  return {
    error: null,
    value: {
      filename, sha256, size_bytes: sizeBytes,
      mime: text(payload.mime, 100), file_format: text(payload.file_format, 50),
      source: text(payload.source, 300), validation_state: validationState,
      provider_history_ref: providerHistoryRef
    }
  };
}

function text(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** Append a real local project. No analysis is executed and no bytes are stored. */
export function createLocalProject(state, payload, options = {}) {
  const checked = validateProjectCreate(payload);
  if (checked.error) return { error: checked.error, state };
  const createdAt = nowIso(options);
  const project = {
    id: options.idFactory ? options.idFactory("proj") : localId("proj", options),
    name: checked.value.name,
    description: checked.value.description,
    scientific_objective: checked.value.scientific_objective,
    status: checked.value.status,
    created_at: createdAt,
    updated_at: createdAt,
    is_demo: false
  };
  return { error: null, state: { ...state, projects: [...state.projects, project] }, project };
}

export function patchLocalProject(state, id, patch, options = {}) {
  const checked = validateProjectPatch(patch);
  if (checked.error) return { error: checked.error, state };
  let found = false;
  const projects = state.projects.map((project) => {
    if (project.id !== id) return project;
    found = true;
    return { ...project, ...checked.value, updated_at: nowIso(options) };
  });
  if (!found) return { error: "Project not found.", state };
  return { error: null, state: { ...state, projects } };
}

export function createLocalDataset(state, projectId, payload, options = {}) {
  const checked = validateDatasetCreate(payload);
  if (checked.error) return { error: checked.error, state };
  const dataset = {
    id: options.idFactory ? options.idFactory("ds") : localId("ds", options),
    project_id: projectId,
    filename: checked.value.filename,
    sha256: checked.value.sha256,
    size_bytes: checked.value.size_bytes,
    mime: checked.value.mime || null,
    file_format: checked.value.file_format || null,
    source: checked.value.source || null,
    validation_state: checked.value.validation_state,
    provider_history_ref: checked.value.provider_history_ref || null,
    storage_ref: "metadata-only://none",
    created_at: nowIso(options),
    is_demo: false
  };
  return { error: null, state: { ...state, datasets: [...state.datasets, dataset] }, dataset };
}

export function isSample(record) {
  return Boolean(record && typeof record === "object" && (record.is_demo === true || record.sample === true));
}

export function resourceId(record) {
  return record?.id ?? record?.public_id ?? "unknown";
}

export function shortSha(value, length = 12) {
  const sha = String(value ?? "");
  return sha ? `${sha.slice(0, length)}${sha.length > length ? "…" : ""}` : "not recorded";
}

export function isAttentionRun(run) {
  return ATTENTION_STATES.includes(String(run?.state ?? ""));
}

export function isCompletedRun(run) {
  return String(run?.state ?? "") === "succeeded";
}

export function attentionCount(runs) {
  return (Array.isArray(runs) ? runs : []).filter(isAttentionRun).length;
}

export function completedCount(runs) {
  return (Array.isArray(runs) ? runs : []).filter(isCompletedRun).length;
}

/** Latest ISO timestamp drawn only from real metadata fields. */
export function lastActivity(project, runs = [], datasets = []) {
  const values = [];
  const add = (value) => {
    if (typeof value === "string" && value && !Number.isNaN(Date.parse(value))) values.push(value);
  };
  add(project?.updated_at);
  add(project?.created_at);
  for (const run of Array.isArray(runs) ? runs : []) {
    add(run?.completed_at);
    add(run?.created_at);
  }
  for (const dataset of Array.isArray(datasets) ? datasets : []) {
    add(dataset?.uploaded_at);
    add(dataset?.created_at);
  }
  if (!values.length) return null;
  return values.reduce((latest, value) => (Date.parse(value) > Date.parse(latest) ? value : latest), values[0]);
}

/**
 * Derive the six-step progression strip from actual project data. A step is
 * never reported as complete unless a real record proves it.
 */
export function workflowStages({ project = {}, datasets = [], runs = [] } = {}) {
  const record = Array.isArray(runs) ? runs : [];
  const data = Array.isArray(datasets) ? datasets : [];
  const states = record.map((run) => String(run?.state ?? ""));
  const has = (list) => states.some((state) => list.includes(state));
  const objective = typeof project?.scientific_objective === "string" && project.scientific_objective.trim();
  const stage = (label, status, detail) => ({ label, status, detail });
  return [
    stage("Question", objective ? "completed" : "not started",
      objective ? "Scientific objective recorded." : "No scientific objective recorded."),
    stage("Dataset", data.length ? "completed" : "not started",
      data.length ? `${data.length} dataset record(s) registered (metadata only).` : "No dataset metadata registered."),
    stage("Analysis plan", has(PLANNING_STATES) ? "ready" : (has([...POST_APPROVAL_STATES, ...ATTENTION_STATES]) ? "completed" : "not started"),
      has(PLANNING_STATES) ? "Draft/planned run recorded; no execution." :
        (has([...POST_APPROVAL_STATES, ...ATTENTION_STATES]) ? "A run record exists beyond planning." : "No planned or draft run recorded.")),
    stage("Approval", states.includes("awaiting_approval") ? "awaiting approval" : (has(POST_APPROVAL_STATES) ? "completed" : "not started"),
      states.includes("awaiting_approval") ? "A run is waiting for approval in the existing approval UI." :
        (has(POST_APPROVAL_STATES) ? "A run has advanced past approval." : "No run has reached approval.")),
    stage("Execution", has(ACTIVE_EXECUTION_STATES) ? "in progress" : (states.includes("succeeded") ? "completed" :
      (states.includes("failed") || states.includes("cancelled") ? "unavailable" : "not started")),
      has(ACTIVE_EXECUTION_STATES) ? "A real run reports an active execution stage." :
        (states.includes("succeeded") ? "A run reports successful completion." :
          (states.includes("failed") || states.includes("cancelled") ? "The run record reports failed or cancelled." : "No execution stage recorded."))),
    stage("Results", states.includes("succeeded") ? "completed" : "unavailable",
      states.includes("succeeded") ? "A succeeded run with a provenance record exists." : "No succeeded run exists in this project.")
  ];
}

/** Search/filter the project roster. runsByProject is keyed by project id. */
export function filterProjects(projects, runsByProject = {}, { query = "", filter = "all" } = {}) {
  const needle = String(query ?? "").trim().toLowerCase();
  return (Array.isArray(projects) ? projects : []).filter((project) => {
    const runs = runsByProject[resourceId(project)] ?? [];
    if (filter === "active" && String(project?.status ?? "active") !== "active") return false;
    if (filter === "archived" && String(project?.status ?? "") !== "archived") return false;
    if (filter === "attention" && attentionCount(runs) === 0) return false;
    if (!needle) return true;
    const haystack = [project?.name, project?.scientific_objective, project?.description]
      .filter((value) => typeof value === "string").join(" ").toLowerCase();
    return haystack.includes(needle);
  });
}

/** Most recently active project id, derived from run/dataset/project metadata. */
export function mostRecentlyActive(projects, runsByProject = {}, datasetsByProject = {}) {
  let bestId = null;
  let bestTime = -1;
  for (const project of Array.isArray(projects) ? projects : []) {
    const id = resourceId(project);
    const activity = lastActivity(project, runsByProject[id] ?? [], datasetsByProject[id] ?? []);
    const time = activity ? Date.parse(activity) : -1;
    if (Number.isFinite(time) && time > bestTime) { bestTime = time; bestId = id; }
  }
  return bestId;
}

/** Parse a workbench deep link. Unknown views fall back to overview. */
export function parseWorkbenchUrl(search = "") {
  let params;
  try { params = new URLSearchParams(search); } catch { params = new URLSearchParams(); }
  const rawProject = params.get("project") ?? "";
  const rawView = params.get("view") ?? "overview";
  return {
    projectId: PROJECT_ID_PATTERN.test(rawProject) ? rawProject : null,
    view: WORKSPACE_VIEWS.includes(rawView) ? rawView : "overview",
    hadProjectParam: params.has("project")
  };
}

export function buildWorkbenchUrl(projectId, view = "overview") {
  return `?project=${encodeURIComponent(projectId)}&view=${encodeURIComponent(WORKSPACE_VIEWS.includes(view) ? view : "overview")}`;
}

export function isStudioRunId(value) {
  return STUDIO_RUN_ID_PATTERN.test(String(value ?? ""));
}

export function isWorkspaceRunId(value) {
  return WORKSPACE_RUN_ID_PATTERN.test(String(value ?? ""));
}

/**
 * Human-readable summary of a stage for the strip; never upgrades status.
 */
export function stageSummary(stages) {
  return (Array.isArray(stages) ? stages : [])
    .map((stage) => `${stage.label}: ${stage.status}`).join(" · ");
}

/**
 * Orchestration provenance decision. The authoritative
 * /api/assistant/orchestration/reason DTO returns `generated` as an OBJECT when
 * a real provider replied, and `generated: false` on unavailable/error paths.
 * `generated: true` belongs to the chat endpoint and is not used here.
 * Returns a display descriptor only for a genuine generated object; `false`
 * means omit the section entirely, with no invented reason.
 */
export const ORCHESTRATION_GENERATED_LABEL = "Generated text · unverified";

function safeStrList(value, maxItems = 12, maxChars = 500) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => item.trim().slice(0, maxChars))
    .slice(0, maxItems);
}

function shallowObjectList(value, maxItems = 12) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === "object" && !Array.isArray(item))
    .map((item) => ({ ...item }))
    .slice(0, maxItems);
}

function allowlistedObjects(value, allowed, maxItems = 12) {
  if (!Array.isArray(value)) return [];
  const keys = Array.isArray(allowed) ? allowed : [];
  return value
    .filter((item) => item && typeof item === "object" && !Array.isArray(item))
    .map((item) => {
      const out = {};
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(item, key)) out[key] = item[key];
      }
      return out;
    })
    .slice(0, maxItems);
}

function textOrNull(value, max = 500) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

export function orchestrationGeneratedView(payload) {
  const generated = payload?.generated;
  if (!generated || typeof generated !== "object" || Array.isArray(generated)) return null;
  // Provenance + model-authored fields are exposed verbatim (bounded) and
  // NEVER upgraded into app facts, scientific evidence, approval or consent.
  const by = textOrNull(generated.by, 80);
  const provider = textOrNull(generated.provider, 120);
  const model = textOrNull(generated.model, 200);
  const generatedAt = textOrNull(generated.generated_at, 80);
  const evidenceStatus = textOrNull(generated.evidence_status, 80);
  const testDouble = generated.test_double === true;
  // The display label is byte-identical; `generated.label` (e.g. a test-double
  // label) is exposed separately as provenance, never replacing it.
  const provenanceLabel = textOrNull(generated.label, 300) ?? ORCHESTRATION_GENERATED_LABEL;
  return {
    label: ORCHESTRATION_GENERATED_LABEL,
    tone: "generated",
    lines: [
      generated.explanation ?? "",
      `Clarifying questions: ${(Array.isArray(generated.clarifying_questions) ? generated.clarifying_questions : []).join(" ") || "none"}`,
      `Tool recommendations: ${(Array.isArray(generated.tool_recommendations) ? generated.tool_recommendations : [])
        .map((item) => `${item?.tool_id ?? "unknown"}: ${item?.why ?? ""}`).join("; ") || "none"}`
    ].filter(Boolean),
    // Model-authored provenance + fields (all unverified).
    by,
    provider,
    model,
    generated_at: generatedAt,
    evidence_status: evidenceStatus,
    test_double: testDouble,
    test_double_label: testDouble ? provenanceLabel : null,
    proposed_steps: allowlistedObjects(generated.proposed_steps, ["tool_id", "rationale", "data_required", "params", "expected_outputs", "scientific_assumptions", "missing_prerequisites", "limitations"], 12),
    required_inputs: safeStrList(generated.required_inputs, 12),
    limitations: safeStrList(generated.limitations, 10),
    expected_outputs: safeStrList(generated.expected_outputs, 10),
    sources_evidence: allowlistedObjects(generated.sources_evidence, ["ref", "note"], 8),
    dataset_observations: safeStrList(generated.dataset_observations, 8, 400),
    provenance: {
      by, provider, model, generated_at: generatedAt,
      evidence_status: evidenceStatus, test_double: testDouble,
      label: provenanceLabel
    }
  };
}

// ------------------------------------------------- verified app_state view

/**
 * Pure structured view of `app_state` (server-verified app/catalog facts
 * only). Returns null when `payload` carries no usable `app_state`. Nothing
 * is invented: approved/executed/submitted are always false, execution status
 * is mapped only from the server-set `execution` object, and model-authored
 * text is never folded into this view.
 */
export function orchestrationPlanView(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const app = payload.app_state;
  if (!app || typeof app !== "object" || Array.isArray(app)) return null;
  const plan = app.plan && typeof app.plan === "object" && !Array.isArray(app.plan) ? app.plan : {};
  const context = app.context && typeof app.context === "object" && !Array.isArray(app.context) ? app.context : null;
  const validation = app.validation && typeof app.validation === "object" && !Array.isArray(app.validation) ? app.validation : null;

  // Catalog facts keyed by advertised tool id; nothing is added.
  const advertised = new Map();
  const advertisedList = Array.isArray(context?.advertised_tools) ? context.advertised_tools : [];
  for (const tool of advertisedList) {
    if (tool && typeof tool === "object" && typeof tool.id === "string") advertised.set(tool.id, tool);
  }

  const rawSteps = Array.isArray(plan.steps) ? plan.steps : [];
  const steps = rawSteps
    .filter((step) => step && typeof step === "object" && !Array.isArray(step))
    .map((step) => {
      const tool = typeof step.tool_id === "string" ? advertised.get(step.tool_id) : null;
      return {
        ...step,
        // Catalog scientific_purpose + limitations attached by id; never invented.
        tool_purpose: typeof tool?.scientific_purpose === "string" ? tool.scientific_purpose : null,
        tool_limitations: safeStrList(tool?.limitations ?? tool?.tool_limitations, 10, 300),
        // Verified app-owned execution safety: proposals are never executable.
        executable: false
      };
    });

  const rawExecution = (app.execution && typeof app.execution === "object" && !Array.isArray(app.execution))
    ? app.execution
    : (plan.execution && typeof plan.execution === "object" && !Array.isArray(plan.execution) ? plan.execution : {});
  const execution = {
    submitted: false,
    requires_approval: rawExecution.requires_approval === true,
    consent_required: rawExecution.consent_required === true,
    approval_via: textOrNull(rawExecution.approval_via, 200),
    notice: textOrNull(rawExecution.notice, 800)
  };

  return {
    kind: "verified_app_state",
    available: payload.available === true,
    context_sources: safeStrList(app.context_sources, 12, 200),
    context_chars: Number.isFinite(app.context_chars) ? app.context_chars : null,
    context_truncated: app.context_truncated === true,
    catalog_version: textOrNull(app.catalog_version, 80),
    context,
    plan_status: textOrNull(plan.status, 80),
    question_kind: textOrNull(plan.question_kind, 80),
    association_blocked: plan.association_blocked === true,
    explicit_identification: plan.explicit_identification === true,
    dataset_id: textOrNull(plan.dataset_id, 120),
    objective: textOrNull(plan.objective, 300),
    steps,
    tool_recommendations: shallowObjectList(plan.tool_recommendations, 12),
    required_inputs: safeStrList(plan.required_inputs, 12),
    clarifying_questions: safeStrList(plan.clarifying_questions, 8),
    limitations: safeStrList(plan.limitations, 10),
    expected_outputs: safeStrList(plan.expected_outputs, 10),
    execution,
    approved: false,
    executed: false,
    submitted: false,
    validation,
    rejected_tools: Array.isArray(validation?.rejected_tools) ? validation.rejected_tools.map((item) => (item && typeof item === "object" ? { ...item } : item)) : [],
    rejected_params: Array.isArray(validation?.rejected_params) ? validation.rejected_params.map((item) => (item && typeof item === "object" ? { ...item } : item)) : [],
    rejected_sources: Array.isArray(validation?.rejected_sources) ? validation.rejected_sources.map((item) => (item && typeof item === "object" ? { ...item } : item)) : [],
    ungrounded_observations_count: Number.isFinite(validation?.ungrounded_observations_count) ? validation.ungrounded_observations_count : 0
  };
}

// Deterministic, non-scientific fallbacks used only when nothing was returned.
const ORCHESTRATION_FOLLOWUP_FALLBACKS = Object.freeze([
  "What research objective should this plan address?",
  "Which owned dataset or genuine stored result should be used?",
  "Which registered tool should be considered, and why?",
  "What required inputs are still missing before any approval?",
  "What would you like clarified before requesting approval?"
]);

/**
 * Pure, deduped follow-up question list drawn ONLY from server-validated or
 * model-authored question strings already present in `payload`; never invents
 * science. Order: generated.clarifying_questions, app plan
 * clarifying_questions, app plan required_inputs; deterministic fallbacks are
 * added only when nothing usable exists. Bounded to `max` entries.
 */
export function orchestrationFollowUps(payload, max = 6) {
  const generated = payload?.generated;
  const generatedQuestions = generated && typeof generated === "object" && !Array.isArray(generated)
    ? safeStrList(generated.clarifying_questions, 8) : [];
  const plan = payload?.app_state?.plan;
  const planQuestions = safeStrList(plan?.clarifying_questions, 8);
  const requiredInputs = safeStrList(plan?.required_inputs, 12);

  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 6;
  const seen = new Set();
  const out = [];
  const push = (value) => {
    const clean = value.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const value of [...generatedQuestions, ...planQuestions, ...requiredInputs]) push(value);
  if (!out.length) for (const value of ORCHESTRATION_FOLLOWUP_FALLBACKS) push(value);
  return out.slice(0, limit);
}

/** Authoritative plan rows carry created_at; generated_at is a legacy alias. */
export function planTimestamp(plan) {
  return plan?.created_at ?? plan?.generated_at ?? "not reported";
}

// ------------------------------------------------------- workflow journey DTO
// Pure views over GET /api/workflow. These helpers only shape server-reported
// fields for display; they never invent a state, a result, a provider or a
// route. Internal API terminology (api_hints, uses, endpoint_hint) is never
// returned here as researcher-facing text.

export const WORKFLOW_STEP_LABELS = Object.freeze({
  complete: "complete",
  ready: "ready",
  needs_input: "needs input",
  requires_approval: "needs approval",
  unavailable: "unavailable",
  verify_with_studio: "verify in Studio"
});

const HINT_DATASET_PATTERN = /^ds_[0-9a-f]{16}$/;
const HINT_RUN_PATTERN = /^(?:job|run)_[0-9a-f]{16}$/;
// The backend DTO quotes real routes inside otherwise human-facing sentences.
// Strip every route-like /api/… substring before any DTO text reaches the DOM.
const API_ROUTE_PATTERN = /\/api\/[A-Za-z0-9_\-.\/?=&%:#]+/g;

function boundText(value, max = 800) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** Bounded researcher-facing text with internal API routes removed. */
export function researcherText(value, max = 800) {
  const clean = boundText(value, max);
  if (!clean) return "";
  return clean.replace(API_ROUTE_PATTERN, "the existing tool").replace(/\s{2,}/g, " ").trim();
}

/** Sentinel: an in-flight response arrived after its generation was replaced. */
export const WORKFLOW_REQUEST_STALE = Object.freeze({ stale: true });

/** Pure decision for a workflow response; stale always wins over ok/failed. */
export function workflowLoadDecision({ generation, currentGeneration, ok }) {
  if (generation !== currentGeneration) return "stale";
  return ok === true ? "ready" : "failed";
}

function stepStateLabel(state) {
  const raw = boundText(state, 60);
  if (!raw) return "not reported";
  return WORKFLOW_STEP_LABELS[raw] ?? raw.replace(/_/g, " ").toLowerCase();
}

/** Chip tone derived from the authoritative step state, never from a guess. */
export function workflowChipTone(state) {
  const value = String(state ?? "");
  if (value === "complete" || value === "succeeded") return "good";
  if (["ready", "needs_input", "requires_approval", "verify_with_studio", "awaiting_approval"].includes(value)) return "warn";
  if (["unavailable", "failed", "cancelled"].includes(value)) return "bad";
  return "";
}

/**
 * Map the DTO's step array into bounded, human-readable rows. `detail` carries
 * only the researcher-facing fields; internal API hints are deliberately not
 * copied. Missing or malformed DTOs yield an empty array.
 */
export function workflowStageViews(dto) {
  const steps = Array.isArray(dto?.steps) ? dto.steps.slice(0, 20) : [];
  const views = [];
  for (const step of steps) {
    if (!step || typeof step !== "object" || Array.isArray(step)) continue;
    const state = typeof step.state === "string" ? step.state : "";
    const detail = [];
    const add = (label, value) => {
      const clean = researcherText(value);
      if (clean) detail.push({ label, text: clean });
    };
    add("Why", step.why);
    add("What you need", step.what_you_need);
    add("Next action", step.next_action);
    add("Expected result", step.expected_result);
    views.push({
      id: boundText(step.id, 80) || "step",
      title: researcherText(step.title, 200) || "Journey step",
      state,
      stateLabel: stepStateLabel(state),
      tone: workflowChipTone(state),
      available: step.available === true,
      requiresApproval: step.requires_approval === true,
      detail
    });
  }
  return views;
}

/** Append or replace `project` without losing an existing query or fragment. */
export function withProjectParam(url, projectId) {
  const raw = typeof url === "string" ? url : "";
  const id = typeof projectId === "string" ? projectId.trim() : "";
  if (!id) return raw;
  const hashIndex = raw.indexOf("#");
  const hash = hashIndex >= 0 ? raw.slice(hashIndex) : "";
  const base = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
  const queryIndex = base.indexOf("?");
  const path = queryIndex >= 0 ? base.slice(0, queryIndex) : base;
  const query = queryIndex >= 0 ? base.slice(queryIndex + 1) : "";
  let params;
  try { params = new URLSearchParams(query); } catch { params = new URLSearchParams(); }
  params.set("project", id);
  return `${path}?${params.toString()}${hash}`;
}

/**
 * The one studio target reported by the DTO. Never substitutes a public demo
 * id when the DTO reports owned runs, and returns null rather than a made-up
 * link when no valid studio reference was supplied.
 */
export function workflowResultsTarget(dto) {
  const url = boundText(dto?.results?.studio_url, 500);
  if (!url) return null;
  const split = url.indexOf("?");
  const path = split >= 0 ? url.slice(0, split) : url;
  if (!path.endsWith("microbiome-studio.html")) return null;
  // Only a same-origin relative reference; reject any scheme, protocol-relative
  // URL or backslash trick so a Studio link can never leak `project` off-origin.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) || path.startsWith("//") || path.includes("\\")) return null;
  let runId = "";
  try { runId = new URLSearchParams(split >= 0 ? url.slice(split + 1) : "").get("run_id") ?? ""; } catch { return null; }
  if (!STUDIO_RUN_ID_PATTERN.test(runId)) return null;
  const demoId = boundText(dto?.results?.public_demo_run_id, 80);
  const ownedIds = (Array.isArray(dto?.runs) ? dto.runs : [])
    .map((run) => boundText(run?.id, 80)).filter(Boolean);
  if (runId === demoId) {
    if (ownedIds.length > 0) return null;
  } else if (!ownedIds.includes(runId)) {
    return null;
  }
  return url;
}

/** A project-level run_ record is opened in Workbench, never in Results Studio. */
export function workflowWorkspaceRunId(dto) {
  const id = boundText(dto?.results?.workspace_run_id, 80);
  if (!WORKSPACE_RUN_ID_PATTERN.test(id)) return null;
  const owned = (Array.isArray(dto?.runs) ? dto.runs : [])
    .some((run) => boundText(run?.id, 80) === id);
  if (!owned) return null;
  const expected = `/api/workspace/runs/${encodeURIComponent(id)}`;
  return dto?.results?.workspace_run_url === expected ? id : null;
}

/** Optional context hints are never authorization; malformed hints are dropped. */
export function parseWorkflowHints(search = "") {
  let params;
  try { params = new URLSearchParams(search); } catch { return { dataset: null, run: null }; }
  const dataset = params.get("dataset") ?? "";
  const run = params.get("run") ?? "";
  return {
    dataset: HINT_DATASET_PATTERN.test(dataset) ? dataset : null,
    run: HINT_RUN_PATTERN.test(run) ? run : null
  };
}

/** Bounded, de-duplicated caveats from the DTO's limitations and notice arrays. */
export function journeyNotes(dto, limit = 14) {
  const seen = new Set();
  const result = [];
  const values = [
    ...(Array.isArray(dto?.limitations) ? dto.limitations : []),
    ...(Array.isArray(dto?.notice) ? dto.notice : [])
  ];
  for (const value of values) {
    const clean = researcherText(value, 700);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
    if (result.length >= limit) break;
  }
  return result;
}

/** Run at most `limit` async workers at once, preserving input order. */
export async function mapBounded(items, limit, worker) {
  const entries = Array.isArray(items) ? items : [];
  const results = new Array(entries.length);
  let cursor = 0;
  async function next() {
    while (cursor < entries.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(entries[index], index);
    }
  }
  const lanes = Math.max(1, Math.min(Number(limit) || 1, entries.length));
  await Promise.all(Array.from({ length: lanes }, next));
  return results;
}
