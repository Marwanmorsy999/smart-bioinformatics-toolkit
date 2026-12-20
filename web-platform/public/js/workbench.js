// M7.22A research workbench controller.
//
// Access precedence mirrors workspace.js and reuses auth-session.js unchanged:
//   1. server-verified human session (HttpOnly cookie, same-origin fetch);
//   2. operator X-Agent-Token (memory only, never localStorage/URL/link);
//   3. local browser session (m74_workspace_local_v1 metadata only).
// Every value from an API is written with textContent. This page never invents
// a run, a plan, a provider, a dataset byte or a result.

import {
  AUTH_UNCONFIGURED_MESSAGE, chooseAccessMode, getSession, signIn, signOut, signUp
} from "./auth-session.js";
import * as D from "./workbench-data.js";
import { chooseDefaultDataset, chooseDefaultProject, buildAutomaticPlanQuestion } from "./autopilot-context.js?v=autopilot-context-20261210-2";
import { describeLocalDatasetFile, datasetFormatFromFilename } from "./dataset-file-metadata.js?v=dataset-file-metadata-20261210-1";
import { saveLocalDatasetCopy, hasLocalDatasetCopy, deleteLocalDatasetCopy, saveLocalDatasetBundle, hasLocalDatasetBundle, deleteLocalDatasetBundle } from "./local-dataset-handoff.js?v=local-dataset-handoff-20261210-2";
import { createWorkbenchAiHandoff, WORKBENCH_AI_HANDOFF_KEY } from "./workbench-ai-handoff.js?v=workbench-ai-handoff-20261212-1";

const $ = (id) => document.getElementById(id);

let wbSelectedDatasetFile = null;
let wbDatasetsRenderGeneration = 0;

const DEMO_ID = "proj_0000000000000000";
const LOCAL_DEMO = Object.freeze({
  is_demo: true, sample: true, execution_mode: "precomputed", disclaimer: D.SAMPLE_DISCLAIMER,
  project: Object.freeze({
    is_demo: true, sample: true, execution_mode: "precomputed", disclaimer: D.SAMPLE_DISCLAIMER,
    id: DEMO_ID, name: "Sample: 16S isolate panel",
    description: "Illustrative project used only to demonstrate workbench layout.",
    scientific_objective: "Demonstrate how a 16S objective is displayed beside its runs.",
    status: "active", created_at: "2026-11-26T00:00:00.000Z", updated_at: "2026-11-26T00:00:00.000Z",
    dataset_count: 2, run_count: 2
  }),
  datasets: Object.freeze([
    Object.freeze({ is_demo: true, sample: true, id: "ds_0000000000000001", project_id: DEMO_ID,
      filename: "sample_panel.fasta", sha256: "d34db33fd34db33fd34db33fd34db33fd34db33fd34db33fd34db33fd34db33f",
      size_bytes: 1234, file_format: "fasta", source: "sample-fixture", validation_state: "passed",
      provider_history_ref: null, storage_ref: "metadata-only://none" }),
    Object.freeze({ is_demo: true, sample: true, id: "ds_0000000000000002", project_id: DEMO_ID,
      filename: "sample_tree_reference.fasta", sha256: "a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4",
      size_bytes: 512, file_format: "fasta", source: "sample-fixture", validation_state: "passed",
      provider_history_ref: "sample-history-ref-only", storage_ref: "metadata-only://provider-history" })
  ]),
  runs: Object.freeze([
    Object.freeze({ is_demo: true, sample: true, id: "run_0000000000000001", project_id: DEMO_ID,
      workflow_id: "16s-rrna-identification", workflow_version: "1.0.0", state: "succeeded",
      objective: "Sample objective: identify the isolate panel.",
      created_at: "2026-11-26T00:00:00.000Z", completed_at: "2026-11-26T00:00:01.000Z",
      input_datasets: ["ds_0000000000000001"], execution_provider: "sample-fixture",
      execution_mode: "precomputed", validation_status: "passed" }),
    Object.freeze({ is_demo: true, sample: true, id: "run_0000000000000002", project_id: DEMO_ID,
      workflow_id: "msa-phylogenetics", workflow_version: "1.0.0", state: "planned",
      objective: "Sample objective: align and build a tree (NOT executed).",
      created_at: "2026-11-26T00:00:02.000Z", completed_at: null,
      input_datasets: ["ds_0000000000000002"], execution_provider: null,
      execution_mode: "precomputed", validation_status: "pending" })
  ])
});

const FLAGSHIP_QUESTION =
  "Explain the microbial diversity evidence in my project and recommend appropriate next analyses.";

const SUGGESTED_QUESTIONS = Object.freeze([
  "Is this dataset suitable for 16S analysis?",
  "What is missing before a group comparison can be planned?",
  "Which taxa are associated with the recorded variables, and what is missing?",
  "What should be checked before interpreting a stored result?"
]);

const state = {
  token: "",
  accessMode: "local",
  session: null,
  authUnconfigured: false,
  local: D.emptyLocalState(),
  projects: [],
  projectCounts: {},
  runsByProject: {},
  datasetsByProject: {},
  dataUnavailable: new Set(),
  currentProjectId: null,
  currentProject: null,
  explicitProjectLink: false,
  datasets: [],
  runs: [],
  // GET /api/workflow is the primary journey source in server mode. A failed
  // fetch clears these; no other project, sample or invented value is used.
  workflow: null,
  workflowError: null,
  workflowRequestId: 0,
  demo: null,
  isDemoProject: false,
  view: "overview",
  filter: "all",
  query: "",
  datasetQuery: "",
  openRunId: null,
  assistantLoadedFor: null,
  assistant: { human: false, provider: false, contextOk: false, status: null, identity: null, context: null }
};

const desktopAssistant = window.matchMedia("(min-width: 1181px)");

function serverMode() { return state.accessMode !== "local"; }
function modeName() {
  return state.accessMode === "session" ? "server-verified session"
    : state.accessMode === "operator" ? "operator" : "local";
}
function isFileMode() { return window.location.protocol === "file:"; }

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}
function setStatus(message) {
  let value = String(message ?? "");
  if (state.accessMode === "session" && /No server session|local browser session|Not signed in/i.test(value)) {
    value = "Server-verified researcher session is active.";
  }
  $("wb-status").textContent = value;
}
function setText(id, value) { const node = $(id); if (node) node.textContent = String(value ?? ""); }
function safeGetItem(key) { try { return localStorage.getItem(key); } catch { return null; } }
function safeSetItem(key, value) { try { localStorage.setItem(key, value); } catch { /* memory only */ } }
function safeRemoveItem(key) { try { localStorage.removeItem(key); } catch { /* nothing stored */ } }

/**
 * Invalidate every in-flight workflow response and drop any context that could
 * belong to a previous project or account. The generation counter is bumped
 * BEFORE a reload so a late response from the old context is always discarded.
 */
function invalidateWorkflowState({ clearRoster = true } = {}) {
  state.workflowRequestId += 1;
  state.workflow = null;
  state.workflowError = null;
  state.currentProjectId = null;
  state.currentProject = null;
  state.datasets = [];
  state.runs = [];
  state.assistantLoadedFor = null;
  const assistantTimeline = document.getElementById("wb-assistant-timeline");
  if (assistantTimeline) assistantTimeline.replaceChildren();
  if (clearRoster) {
    state.projects = [];
    state.projectCounts = {};
    state.runsByProject = {};
    state.datasetsByProject = {};
    state.dataUnavailable = new Set();
  }
}

function updateModeUi() {
  const identity = state.session?.email || state.session?.userId || "identity not reported";
  document.body.dataset.accessMode = state.accessMode;
  const authForm = $("wb-auth-form");
  if (authForm) authForm.classList.toggle("is-authenticated", state.accessMode === "session");
  setText("wb-mode-label", state.accessMode === "session"
    ? `Current mode: server-verified researcher session (${identity}; cookie only).`
    : state.accessMode === "operator"
      ? "Current mode: operator API (token in memory only; not a visitor login)."
      : "Current mode: local browser session (metadata only; no server ownership).");
  setText("wb-session-identity", state.accessMode === "session"
    ? `Signed in as ${identity}; server-verified${state.session?.expiresAt ? ` (expires ${state.session.expiresAt})` : ""}.`
    : "Not signed in. Local browser session or operator token only; no server-verified researcher identity.");
  setText("wb-access-badge-text", modeName());
  $("wb-access-badge").classList.toggle("unavailable", state.accessMode !== "session");
  const signout = $("wb-auth-signout");
  signout.hidden = state.accessMode !== "session";
  $("wb-operator-enable").disabled = state.accessMode === "session";
  $("wb-operator-disable").textContent = state.accessMode === "session"
    ? "Sign out and return to local session" : "Return to local session";
  $("wb-auth-unconfigured").hidden = !state.authUnconfigured;
}

// ---------------------------------------------------------------- API layer

async function apiRaw(path, options = {}) {
  const headers = { Accept: "application/json", ...(options.headers ?? {}) };
  if (state.accessMode === "operator" && state.token) headers["X-Agent-Token"] = state.token;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(path, {
      method: options.method ?? "GET", credentials: "same-origin", headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
    });
  } catch (error) {
    return { ok: false, status: 0, error: `Request failed: ${error.message}`, body: null };
  }
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  const error = body?.error ?? body?.message ?? `HTTP ${response.status}`;
  if (!response.ok && response.status === 401) await recheckAfterUnauthorized();
  return { ok: response.ok === true, status: response.status, error: String(error), body };
}

async function api(path, options = {}) {
  const result = await apiRaw(path, options);
  if (!result.ok) throw new Error(result.error);
  return result.body;
}

/**
 * The authoritative journey read. Same-origin credentials and the in-memory
 * operator token are supplied by apiRaw(); dataset/run are context hints only
 * and never grant access. A failed or stale response clears all project context.
 */
async function loadWorkflow(projectId, { dataset = null, run = null } = {}) {
  const generation = ++state.workflowRequestId;
  if (!serverMode()) return null;
  if (!projectId) {
    state.workflow = null;
    state.workflowError = "No project was selected.";
    return null;
  }
  const params = new URLSearchParams();
  params.set("project", projectId);
  if (dataset) params.set("dataset", dataset);
  if (run) params.set("run", run);
  // Fetch resilience: a transport error becomes an honest failed result.
  const result = await apiRaw(`/api/workflow?${params.toString()}`)
    .catch(() => ({ ok: false, status: 0, error: "request failed", body: null }));
  // A stale response is NOT a genuine failure: it must never tear down the
  // newer project's view, set an error, or overwrite a newer status message.
  if (generation !== state.workflowRequestId) return D.WORKFLOW_REQUEST_STALE;

  if (!result.ok || !result.body || typeof result.body !== "object" || !result.body.project) {
    state.workflow = null;
    state.workflowError = result.error || "the workflow endpoint returned no project context";
    state.currentProject = null;
    state.datasets = [];
    state.runs = [];
    state.assistantLoadedFor = null;
    setStatus(`Workflow context could not be loaded (HTTP ${result.status}: ${state.workflowError}). No other project, local sample or invented value was substituted.`);
    return null;
  }

  const dto = result.body;
  // Keep the richer owner-scoped project DTO from /api/workspace/projects.
  // The workflow composition endpoint intentionally returns a reduced summary
  // and omits timestamps/description; merge by the exact project id.
  const knownProjects = Array.isArray(state.projects) ? state.projects : [];
  const mergeProject = (project) => {
    if (!project || typeof project !== "object") return project;
    const known = knownProjects.find((item) => D.resourceId(item) === D.resourceId(project));
    return {
      ...(known ?? {}),
      ...project,
      scientific_objective: project.scientific_objective ?? known?.scientific_objective ?? null,
      description: project.description ?? known?.description ?? null,
      created_at: project.created_at ?? known?.created_at ?? null,
      updated_at: project.updated_at ?? known?.updated_at ?? null
    };
  };
  state.workflow = dto;
  state.workflowError = null;
  state.currentProject = mergeProject(dto.project);
  state.projects = Array.isArray(dto.projects) ? dto.projects.map(mergeProject) : knownProjects;
  state.projectCounts = {};
  for (const project of state.projects) {
    const id = D.resourceId(project);
    state.projectCounts[id] = { datasets: project.dataset_count ?? 0, runs: project.run_count ?? 0 };
  }
  state.datasets = Array.isArray(dto.datasets) ? dto.datasets : [];
  state.runs = Array.isArray(dto.runs) ? dto.runs : [];
  state.datasetsByProject[projectId] = state.datasets;
  state.runsByProject[projectId] = state.runs;
  return dto;
}

async function recheckAfterUnauthorized() {
  if (state.accessMode === "session") {
    let observed;
    try { observed = await getSession(); } catch { observed = { state: "error" }; }
    if (observed.state !== "signed-in") {
      invalidateWorkflowState();
      state.session = null;
      state.accessMode = "local";
      state.token = "";
      $("wb-agent-token").value = "";
      state.authUnconfigured = observed.state === "unconfigured";
      updateModeUi();
      showHome({ push: false });
      setStatus(observed.state === "unconfigured"
        ? `${AUTH_UNCONFIGURED_MESSAGE}. Returned to the local browser session.`
        : "The server session is no longer valid (signed out or expired). Returned to the local browser session.");
    }
  } else if (state.accessMode === "operator") {
    invalidateWorkflowState();
    state.token = "";
    $("wb-agent-token").value = "";
    state.accessMode = "local";
    updateModeUi();
    showHome({ push: false });
    setStatus("The operator token was rejected by the server. Returned to the local browser session.");
  }
}

// ----------------------------------------------------------- access actions

async function applySession(observed, message) {
  if (observed?.state !== "signed-in" || !observed.session) {
    setStatus(message ?? "No server-verified session was returned.");
    return false;
  }
  // Keep the deep link only as an id to re-authorize under the new account;
  // all previously rendered context is invalidated before the reload.
  const linkedProjectId = state.currentProjectId;
  invalidateWorkflowState();
  state.currentProjectId = linkedProjectId;
  state.session = observed.session;
  state.accessMode = chooseAccessMode({ session: state.session, operatorToken: state.token, localOnly: isFileMode() });
  state.authUnconfigured = false;
  updateModeUi();
  renderJourney(null);
  try {
    await loadProjects();
    setStatus(message ?? `Signed in as ${state.session.email || state.session.userId}; server-verified session.`);
  } catch (error) {
    await recheckAfterUnauthorized();
    setStatus(`Session API call failed: ${error.message}`);
  }
  return true;
}

async function finishSignOut(message) {
  invalidateWorkflowState();
  state.session = null;
  state.accessMode = "local";
  state.token = "";
  $("wb-agent-token").value = "";
  showHome({ push: true });
  updateModeUi();
  setStatus(message);
}

function reportFailedSignOut(observed, error) {
  const detail = error?.message ?? observed?.message ?? "session still verified";
  setStatus(`Sign out did not complete (${detail}); the researcher session remains active.`);
}

function wireAccess() {
  const accessDisclosure = $("wb-access");
  const accessBadge = $("wb-access-badge");
  const syncAccessExpanded = () => {
    accessBadge.setAttribute("aria-expanded", String(accessDisclosure.open));
  };
  accessDisclosure.addEventListener("toggle", syncAccessExpanded);
  accessBadge.addEventListener("click", () => {
    accessDisclosure.open = true;
    syncAccessExpanded();
    accessDisclosure.scrollIntoView({ block: "nearest", behavior: "smooth" });
    if (state.accessMode === "session") {
      accessDisclosure.querySelector("summary")?.focus();
    } else {
      $("wb-auth-email").focus({ preventScroll: true });
    }
  });
  syncAccessExpanded();

  $("wb-auth-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = $("wb-auth-email").value.trim();
    const password = $("wb-auth-password").value;
    if (!email || password.length < 8) {
      setStatus("Enter an email and a password of at least 8 characters.");
      return;
    }
    try {
      const observed = await signUp({ email, password, name: $("wb-auth-name").value });
      if (!observed.ok) {
        if (observed.state === "unconfigured") {
          state.authUnconfigured = true;
          updateModeUi();
          setStatus(`${AUTH_UNCONFIGURED_MESSAGE}. The local browser session remains available.`);
        } else setStatus(`Account creation failed: ${observed.message}`);
        return;
      }
      await applySession(observed, `Account created for ${observed.session?.email || "researcher"}; server-verified. No email was sent.`);
    } catch (error) { setStatus(`Account creation failed: ${error.message}`); }
  });

  $("wb-auth-signin").addEventListener("click", async () => {
    const email = $("wb-auth-email").value.trim();
    const password = $("wb-auth-password").value;
    if (!email || !password) { setStatus("Enter your email and password to sign in."); return; }
    try {
      const observed = await signIn({ email, password });
      if (!observed.ok) {
        if (observed.state === "unconfigured") {
          state.authUnconfigured = true;
          updateModeUi();
          setStatus(`${AUTH_UNCONFIGURED_MESSAGE}. The local browser session remains available.`);
        } else setStatus(`Sign in failed: ${observed.message}`);
        return;
      }
      await applySession(observed, `Signed in as ${observed.session?.email || "researcher"}; server-verified session.`);
    } catch (error) { setStatus(`Sign in failed: ${error.message}`); }
  });

  $("wb-auth-signout").addEventListener("click", async () => {
    try {
      const observed = await signOut();
      if (!observed.ok || observed.state !== "signed-out") { reportFailedSignOut(observed); return; }
      await finishSignOut("Signed out. The server cleared the cookie; returned to the local browser session.");
    } catch (error) { reportFailedSignOut(null, error); }
  });

  $("wb-operator-enable").addEventListener("click", async () => {
    if (state.accessMode === "session") {
      setStatus("A verified researcher session is active and takes precedence; operator access is disabled.");
      return;
    }
    const candidate = $("wb-agent-token").value.trim();
    // Keep the secret only in this module's memory, never in the DOM field.
    $("wb-agent-token").value = "";
    if (!candidate) { setStatus("Enter the existing operator token before enabling operator mode."); return; }
    const linkedProjectId = state.currentProjectId;
    invalidateWorkflowState();
    state.currentProjectId = linkedProjectId;
    state.token = candidate;
    state.accessMode = "operator";
    updateModeUi();
    renderJourney(null);
    try {
      await loadProjects();
      setStatus("Operator mode enabled. The token is in memory only; it is not a visitor login.");
    } catch (error) {
      invalidateWorkflowState();
      state.token = "";
      $("wb-agent-token").value = "";
      state.accessMode = "local";
      updateModeUi();
      setStatus(`Operator mode failed: ${error.message}`);
    }
  });

  $("wb-operator-disable").addEventListener("click", async () => {
    if (state.accessMode === "session") {
      try {
        const observed = await signOut();
        if (!observed.ok || observed.state !== "signed-out") { reportFailedSignOut(observed); return; }
        await finishSignOut("Signed out through the access panel; the server cookie is cleared. Returned to local.");
      } catch (error) { reportFailedSignOut(null, error); }
      return;
    }
    invalidateWorkflowState();
    state.token = "";
    $("wb-agent-token").value = "";
    state.accessMode = "local";
    updateModeUi();
    showHome({ push: true });
    setStatus("Returned to local browser session; the operator token was cleared from memory.");
  });

  $("wb-local-clear").addEventListener("click", () => {
    safeRemoveItem(D.LOCAL_KEY);
    state.local = D.emptyLocalState();
    invalidateWorkflowState();
    showHome({ push: true });
    setStatus("Cleared local sample/session metadata. No server data was touched.");
  });
}

// ------------------------------------------------------------------ projects

async function loadProjects({ silent = false, autoOpenDefault = true } = {}) {
  state.projects = [];
  state.projectCounts = {};
  state.runsByProject = {};
  state.datasetsByProject = {};
  state.dataUnavailable = new Set();
  if (serverMode()) {
    // Read the full project DTO, including the stored objective and timestamps.
    // The workflow endpoint remains the authoritative source for per-project
    // datasets/runs when a project is opened, but its roster is intentionally lean.
    const roster = await api("/api/workspace/projects");
    state.projects = Array.isArray(roster?.projects) ? roster.projects : [];
    for (const project of state.projects) {
      const id = D.resourceId(project);
      state.projectCounts[id] = { datasets: project.dataset_count ?? 0, runs: project.run_count ?? 0 };
    }
  } else {
    state.projects = [...state.local.projects].sort((a, b) =>
      String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  }

  const projects = state.projects.slice(0, 40);
  // Keep bounded processing for the local metadata path and for deriving the
  // DTO-facing arrays. No per-project network read happens in server mode.
  await D.mapBounded(projects, 4, async (project) => {
    const id = D.resourceId(project);
    if (serverMode()) {
      // The summary reports counts, not attention flags or timestamps. Leave
      // these arrays empty so no status or activity value is invented.
      state.datasetsByProject[id] = [];
      state.runsByProject[id] = [];
    } else {
      state.datasetsByProject[id] = state.local.datasets.filter((item) => item.project_id === id);
      state.runsByProject[id] = state.local.runs.filter((item) => item.project_id === id);
    }
  });

  renderHome();
  if (state.currentProjectId) {
    const found = state.projects.some((project) => D.resourceId(project) === state.currentProjectId);
    if (found || state.currentProjectId === DEMO_ID) {
      await openProject(state.currentProjectId, { push: false });
    } else {
      state.currentProjectId = null;
      showHome({ push: false });
      if (!silent) setStatus("The project referenced in the URL was not found in the current access mode.");
    }
  } else if (!state.explicitProjectLink && autoOpenDefault) {
    // Only auto-open when the verified roster has one unambiguous active
    // project. Invalid/foreign deep links never fall back to another study.
    // Callers creating a project suppress this convenience open so they can
    // explicitly open the newly-created record and persist its project URL.
    const selected = chooseDefaultProject(state.projects);
    const selectedId = D.resourceId(selected ?? {});
    if (selected && selectedId !== "unknown") {
      state.currentProjectId = selectedId;
      await openProject(selectedId, { push: false });
    }
  }
  if (!silent && !state.currentProjectId && !state.workflowError) {
    setStatus(`${state.projects.length} project(s) available in ${modeName()} mode.`);
  }
}

function renderHome() {
  const visible = D.filterProjects(state.projects, state.runsByProject, { query: state.query, filter: state.filter });
  const list = $("wb-project-list");
  list.replaceChildren();
  if (visible.length === 0) {
    list.append(el("div", "wb-empty", state.projects.length === 0
      ? "No projects yet. Create a real project above or open the clearly labelled sample. Nothing has been invented."
      : serverMode() && state.filter === "attention"
        ? "Needs-attention flags are not reported by the workflow summary; no value was invented."
        : "No projects match the current search or filter."));
  }
  const recentId = D.mostRecentlyActive(state.projects, state.runsByProject, state.datasetsByProject);
  for (const project of visible) {
    const id = D.resourceId(project);
    const runs = state.runsByProject[id] ?? [];
    const datasets = state.datasetsByProject[id] ?? [];
    const card = el("article", `wb-project-card${recentId === id ? " recent" : ""}`);
    const main = el("div");
    const title = el("button", "wb-project-title", project.name ?? "Untitled project");
    title.type = "button";
    title.addEventListener("click", () => openProject(id).catch((error) => setStatus(`Open failed: ${error.message}`)));
    main.append(title);
    main.append(el("p", "wb-project-objective", project.scientific_objective || "No scientific objective recorded."));
    const meta = el("p", "wb-project-meta");
    const unknown = state.dataUnavailable.has(id);
    const counts = state.projectCounts[id] ?? null;
    meta.append(el("span", "", `Dataset records: ${serverMode() ? (counts?.datasets ?? "not reported") : (unknown ? "unavailable" : datasets.length)}`));
    meta.append(el("span", "", `Analyses: ${serverMode() ? (counts?.runs ?? "not reported") : (unknown ? "unavailable" : runs.length)}`));
    meta.append(el("span", "", `Needs attention: ${serverMode() ? "not reported" : (unknown ? "unavailable" : D.attentionCount(runs))}`));
    meta.append(el("span", "", `Last activity: ${serverMode() ? "not reported" : (D.lastActivity(project, runs, datasets) ?? "not recorded")}`));
    main.append(meta);
    card.append(main);

    const aside = el("div", "wb-project-actions-cell");
    aside.append(el("span", "wb-chip-static" + (D.isSample(project) ? " sample" : ""),
      D.isSample(project) ? D.SAMPLE_LABEL : String(project.status ?? "active")));
    if (recentId === id) aside.append(el("span", "wb-chip-static good", "recently active"));
    if (!serverMode() && D.attentionCount(runs) > 0) {
      aside.append(el("span", "wb-chip-static warn", `${D.attentionCount(runs)} need attention`));
    }
    aside.append(el("button", "wb-btn small", "Open project"));
    aside.lastElementChild.type = "button";
    aside.lastElementChild.addEventListener("click", () => openProject(id).catch((error) => setStatus(`Open failed: ${error.message}`)));
    card.append(aside);
    list.append(card);
  }

  const allRuns = Object.values(state.runsByProject).flat();
  const counts = Object.values(state.projectCounts);
  setText("wb-summary-datasets", serverMode()
    ? counts.reduce((sum, item) => sum + (item.datasets ?? 0), 0)
    : Object.values(state.datasetsByProject).reduce((sum, items) => sum + items.length, 0));
  // Label says "Run records"; never imply completion. Total runs in both modes.
  setText("wb-summary-analyses", serverMode()
    ? counts.reduce((sum, item) => sum + (item.runs ?? 0), 0)
    : allRuns.length);
  setText("wb-summary-attention", serverMode() ? "not reported" : D.attentionCount(allRuns));
  setText("wb-recent-label", recentId
    ? `Recently active: ${state.projects.find((p) => D.resourceId(p) === recentId)?.name ?? recentId}`
    : serverMode() ? "Last activity is not reported by the workflow summary." : "No project activity recorded.");
}

async function getDemo() {
  if (state.demo) return state.demo;
  if (serverMode()) state.demo = await api("/api/workspace/demo");
  else state.demo = LOCAL_DEMO;
  return state.demo;
}

async function openSample() {
  try {
    const demo = await getDemo();
    setStatus(`${D.SAMPLE_LABEL}: ${demo.disclaimer ?? D.SAMPLE_DISCLAIMER}`);
    await openProject(D.resourceId(demo.project ?? demo));
  } catch (error) { setStatus(`Sample could not be loaded: ${error.message}`); }
}

async function openProject(id, { push = true, view = null } = {}) {
  let project;
  let datasets;
  let runs;
  let dto = null;
  // A fresh open invalidates any in-flight DTO before the new request starts.
  invalidateWorkflowState({ clearRoster: false });
  state.isDemoProject = false;
  if (id === DEMO_ID) {
    // The labelled sample keeps its existing, fixed read-only behaviour.
    const demo = await getDemo();
    project = demo.project;
    datasets = demo.datasets ?? [];
    runs = demo.runs ?? [];
    state.isDemoProject = true;
  } else if (serverMode()) {
    // dataset/run are context hints only and never authorize the read.
    const hints = D.parseWorkflowHints(window.location.search);
    const pending = loadWorkflow(id, hints);
    // loadWorkflow() bumps the generation synchronously; capture it before
    // awaiting so a superseding open/transition can be detected reliably.
    const myGeneration = state.workflowRequestId;
    const outcome = await pending;
    // Stale response (a newer open/transition/sign-out won): render nothing.
    // Crucially, do NOT call showHome() or overwrite the newer status here.
    if (state.workflowRequestId !== myGeneration) return false;
    if (outcome === D.WORKFLOW_REQUEST_STALE || (outcome && outcome.stale === true)) return false;
    dto = outcome;
    if (!dto) {
      const message = state.workflowError ?? "workflow context unavailable";
      showHome({ push: false });
      setStatus(`Workflow unavailable: ${message}. No other project, local sample or invented value was substituted.`);
      return false;
    }
    project = state.currentProject;
    datasets = state.datasets;
    runs = state.runs;
  } else {
    project = state.local.projects.find((item) => D.resourceId(item) === id) ?? null;
    datasets = state.local.datasets.filter((item) => item.project_id === id);
    runs = state.local.runs.filter((item) => item.project_id === id);
  }
  if (!project) { setStatus("Project not found."); return false; }

  // Assistant context must be reloaded whenever the project id changes.
  if (state.assistantLoadedFor !== id) state.assistantLoadedFor = null;
  state.currentProjectId = id;
  state.currentProject = project;
  state.datasets = datasets;
  state.runs = runs;
  state.openRunId = null;
  $("wb-home").hidden = true;
  $("wb-project").hidden = false;
  renderProject();
  renderJourney(dto);
  wireOutboundProjectLinks();
  selectView(view ?? state.view ?? "overview", { push: false });
  if (push) history.pushState({}, "", D.buildWorkbenchUrl(id, state.view));
  if (state.isDemoProject) setStatus(`${D.SAMPLE_LABEL}: opened fixed precomputed data. No analysis was executed.`);
  else if (state.dataUnavailable.has(id)) setStatus("Project opened, but its dataset/run lists could not be loaded in this access mode; counts are shown as unavailable.");
  loadAssistant(id);
  return true;
}

function showHome({ push = true } = {}) {
  invalidateWorkflowState();
  state.isDemoProject = false;
  state.openRunId = null;
  renderJourney(null);
  $("wb-project").hidden = true;
  $("wb-home").hidden = false;
  renderHome();
  wireOutboundProjectLinks();
  // Workers assets serves the page at /workbench after a 307 from
  // /workbench.html; keep history on the canonical, already-cached path.
  if (push) history.pushState({}, "", window.location.pathname.replace(/\.html$/, ""));
  // Rebuild the roster that was just cleared, without overwriting a status.
  loadProjects({ silent: true }).catch((error) => setStatus(`Roster reload failed: ${error.message}`));
}

/** Propagate the active project to every link that leaves this page. */
function wireOutboundProjectLinks() {
  const id = state.currentProjectId;
  for (const link of document.querySelectorAll("[data-wb-project-link]")) {
    link.href = D.withProjectParam(link.dataset.wbProjectLink, id);
  }
}

function renderProject() {
  const project = state.currentProject;
  if (!project) return;
  const name = project.name ?? "Untitled project";
  setText("wb-view-kind", state.isDemoProject ? `${D.SAMPLE_LABEL} · project workspace` : "Project workspace");
  setText("wb-view-name", name);
  setText("wb-view-objective", project.scientific_objective || "No scientific objective recorded.");
  setText("wb-view-description", project.description || "No description recorded.");
  setText("wb-view-meta", `id ${D.resourceId(project)} · status ${project.status ?? "active"} · created ${project.created_at ?? "not recorded"} · updated ${project.updated_at ?? "not recorded"}`);
  const statusChip = $("wb-view-status");
  statusChip.className = "wb-chip-static" + (D.isSample(project) ? " sample" : (project.status === "archived" ? " warn" : " good"));
  statusChip.textContent = D.isSample(project) ? D.SAMPLE_LABEL : String(project.status ?? "active");

  $("wb-edit-name").value = project.name ?? "";
  $("wb-edit-objective").value = project.scientific_objective ?? "";
  $("wb-edit-description").value = project.description ?? "";
  $("wb-edit-status").value = project.status ?? "active";
  const locked = state.isDemoProject;
  $("wb-edit-toggle").disabled = locked;
  $("wb-ds-register").disabled = locked;
  for (const id of ["wb-ds-filename", "wb-ds-size", "wb-ds-sha256", "wb-ds-format", "wb-ds-source", "wb-ds-validation", "wb-ds-provider-ref"]) $(id).disabled = locked;
  const keepLocal = $("wb-ds-keep-local");
  if (keepLocal) {
    keepLocal.disabled = locked || state.accessMode !== "session";
    if (state.accessMode !== "session") keepLocal.checked = false;
  }
  const bundleRegister = $("wb-mb-register-bundle");
  if (bundleRegister) bundleRegister.disabled = locked || state.accessMode !== "session";
  for (const id of ["wb-mb-reads", "wb-mb-barcodes", "wb-mb-metadata"]) {
    const input = $(id);
    if (input) input.disabled = locked || state.accessMode !== "session";
  }
  const keepBundleLocal = $("wb-mb-keep-local");
  if (keepBundleLocal) {
    keepBundleLocal.disabled = locked || state.accessMode !== "session";
    if (state.accessMode !== "session") keepBundleLocal.checked = false;
  }

  const progress = $("wb-progress-list");
  progress.replaceChildren();
  for (const stage of D.workflowStages({ project, datasets: state.datasets, runs: state.runs })) {
    const item = el("li", "wb-progress-step");
    item.dataset.status = stage.status;
    item.append(el("strong", "", stage.label), el("span", "", stage.status), el("span", "", stage.detail));
    progress.append(item);
  }

  const rail = $("wb-rail-projects");
  rail.replaceChildren();
  for (const candidate of state.projects) {
    const id = D.resourceId(candidate);
    const button = el("button", "wb-btn small", candidate.name ?? id);
    button.type = "button";
    button.disabled = id === state.currentProjectId;
    button.addEventListener("click", () => openProject(id).catch((error) => setStatus(`Open failed: ${error.message}`)));
    rail.append(button);
  }
  if (state.isDemoProject) {
    const button = el("button", "wb-btn small", "Sample project");
    button.type = "button";
    button.disabled = true;
    rail.append(button);
  }

  const facts = $("wb-rail-facts");
  facts.replaceChildren();
  const addFact = (label, value) => { facts.append(el("dt", "", label), el("dd", "", value)); };
  addFact("Dataset records", String(state.datasets.length));
  addFact("Run records", String(state.runs.length));
  addFact("Completed", String(D.completedCount(state.runs)));
  addFact("Needs attention", String(D.attentionCount(state.runs)));
  addFact("Last activity", D.lastActivity(project, state.runs, state.datasets) ?? "not recorded");
  if (state.isDemoProject) addFact("Label", D.SAMPLE_LABEL);

  setText("wb-overview-description", project.description || "No description recorded.");
  setText("wb-overview-counts", `${state.datasets.length} dataset record(s) · ${state.runs.length} run record(s) · ${D.completedCount(state.runs)} succeeded · ${D.attentionCount(state.runs)} need attention`);
  const overviewActivity = $("wb-overview-activity");
  overviewActivity.replaceChildren();
  if (!state.runs.length) overviewActivity.append(el("li", "", "No run activity recorded for this project."));
  else {
    for (const run of [...state.runs].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))) {
      overviewActivity.append(el("li", D.isAttentionRun(run) ? "attention" : "",
        `${run.created_at ?? "no date"} · ${D.resourceId(run)} · ${run.state ?? "unknown"} · ${run.workflow_id ?? "unknown workflow"}`));
    }
  }
  renderRuns();
  renderDatasets();
  renderResults();
  renderActivity();
  renderPlanLinks();
  const full = $("wb-assistant-full");
  full.href = D.withProjectParam("research-assistant.html", state.currentProjectId);
}

function renderPlanLinks() {
  const target = $("wb-plan-links");
  target.replaceChildren();
  const id = state.currentProjectId ?? "";
  const ai = el("a", "", "Create or approve a plan in the AI research workspace");
  ai.href = D.withProjectParam("ai.html", id);
  const assistant = el("a", "", "Propose a structured plan in the research assistant");
  assistant.href = D.withProjectParam("research-assistant.html", id);
  target.append(ai, document.createTextNode(" · "), assistant);
}

/**
 * Researcher-facing journey panel. Every value comes from the DTO; internal
 * API terminology is never displayed and no control submits a job.
 */
function renderJourney(dto) {
  const stepsHost = $("wb-journey-steps");
  if (!stepsHost) return;
  stepsHost.replaceChildren();
  for (const id of ["wb-journey-limitations", "wb-journey-approval-links", "wb-journey-results-links"]) {
    $(id).replaceChildren();
  }

  if (!dto) {
    setText("wb-journey-status", state.workflowError
      ? `Research journey unavailable: ${state.workflowError}. No other project's context is shown.`
      : serverMode()
        ? "Open an owned project to load its research journey from the server workflow summary."
        : "The authoritative research journey requires a server-verified session or operator token; this local mode shows metadata only.");
    for (const id of ["wb-journey-ai", "wb-journey-execution", "wb-journey-approval"]) {
      setText(id, "Not reported for this context.");
    }
    setText("wb-journey-providers", "");
    setText("wb-journey-results", "No verified result reference is reported for this context.");
    setText("wb-journey-provenance-text", "No workflow summary is loaded.");
    return;
  }

  setText("wb-journey-status", `Journey loaded from the read-only server workflow summary · version ${dto.workflow_version ?? "not reported"} · generated ${dto.generated_at ?? "not reported"}.`);
  for (const view of D.workflowStageViews(dto)) {
    const item = el("li", "wb-journey-step");
    item.dataset.step = view.id;
    const head = el("div", "wb-journey-step-head");
    head.append(el("strong", "", view.title));
    head.append(el("span", `wb-chip-static${view.tone ? ` ${view.tone}` : ""}`, view.stateLabel));
    if (view.requiresApproval) head.append(el("span", "wb-chip-static warn", "explicit action"));
    item.append(head);
    for (const line of view.detail) item.append(el("p", "", `${line.label}: ${line.text}`));
    stepsHost.append(item);
  }
  if (!stepsHost.childElementCount) {
    stepsHost.append(el("li", "wb-journey-step", "No journey steps were reported for this project."));
  }

  const ai = dto.ai ?? {};
  setText("wb-journey-ai", ai.available === true
    ? "A model provider is reported as available by the existing status endpoint. This journey generates no model text."
    : `Model generation is unavailable${ai.reason ? ` (${D.researcherText(ai.reason, 120)})` : ""}. ${D.researcherText(ai.notice, 700)}`.trim());

  const execution = dto.execution ?? {};
  const providers = Array.isArray(execution.providers) ? execution.providers : [];
  const enabledCount = providers.filter((entry) => entry?.enabled === true).length;
  const reason = D.researcherText(String(execution.reason ?? "").replace(/_/g, " "), 120);
  setText("wb-journey-providers", `Providers reported: ${providers.length}; enabled: ${enabledCount}. Provider availability is not verified by this read-only journey.`);
  setText("wb-journey-execution", `${execution.available === true
    ? "Execution is reported as available."
    : enabledCount === 0
      ? "No execution provider is enabled — review provider configuration."
      : "Provider flags are enabled, but credentials and dependencies are not verified here."}${reason ? ` Reported reason: ${reason}.` : ""} ${D.researcherText(execution.notice, 700)}`.trim());

  const approval = dto.approval ?? {};
  setText("wb-journey-approval", `${approval.requires_explicit_action === true
    ? "Explicit human approval is required."
    : "No explicit-approval requirement was reported."} ${D.researcherText(approval.notice, 700)}`.trim());
  const approvalLink = el("a", "wb-btn small", "Create or approve a plan in the AI research workspace");
  approvalLink.href = D.withProjectParam("ai.html", state.currentProjectId);
  $("wb-journey-approval-links").append(approvalLink);

  const results = dto.results ?? {};
  setText("wb-journey-results", `${results.state ? `State: ${String(results.state).replace(/_/g, " ").slice(0, 80)}. ` : ""}${D.researcherText(results.note, 700)}`.trim());
  const target = D.workflowResultsTarget(dto);
  const workspaceRunId = D.workflowWorkspaceRunId(dto);
  if (target) {
    const link = el("a", "wb-btn small", "Verify stored result in Studio");
    link.href = D.withProjectParam(target, state.currentProjectId);
    $("wb-journey-results-links").append(link);
  } else if (workspaceRunId) {
    const button = el("button", "wb-btn small", "Inspect project run detail");
    button.type = "button";
    button.addEventListener("click", () => {
      selectView("analyses");
      openRunDetail(workspaceRunId).catch((error) => setStatus(`Run detail failed: ${error.message}`));
    });
    $("wb-journey-results-links").append(button);
  } else {
    $("wb-journey-results-links").append(el("span", "wb-note", "No owned result or project run was available for this selection."));
  }

  const notes = $("wb-journey-limitations");
  for (const note of D.journeyNotes(dto)) notes.append(el("li", "", note));
  if (!notes.childElementCount) notes.append(el("li", "", "No caveats were reported for this project."));

  setText("wb-journey-provenance-text", `Workflow version ${dto.workflow_version ?? "not reported"}; generated at ${dto.generated_at ?? "not reported"}; execution mode ${dto.execution_mode ?? "not reported"}; access ${dto.access ?? "not reported"}. All values come from the read-only server summary.`);
}

function selectView(view, { push = true } = {}) {
  const allowed = D.WORKSPACE_VIEWS;
  let selected = allowed.includes(view) ? view : "overview";
  if (desktopAssistant.matches && selected === "assistant") selected = "overview";
  state.view = selected;
  for (const tab of document.querySelectorAll("#wb-tabs .wb-tab")) {
    const active = tab.dataset.view === selected;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll(".wb-tabpanel")) {
    panel.hidden = panel.id !== `wb-tab-${selected}`;
  }
  placeAssistant();
  if (push && state.currentProjectId) {
    history.pushState({}, "", D.buildWorkbenchUrl(state.currentProjectId, selected));
  }
}

function placeAssistant() {
  const node = $("wb-assistant");
  const host = desktopAssistant.matches ? $("wb-assistant-pane") : $("wb-assistant-tab-host");
  if (node.parentElement !== host) host.replaceChildren(node);
}

// ------------------------------------------------------------------ datasets

function renderDatasets() {
  const generation = ++wbDatasetsRenderGeneration;
  const projectId = state.currentProjectId;
  const body = $("wb-datasets-body");
  body.replaceChildren();
  const needle = state.datasetQuery.trim().toLowerCase();
  const datasets = state.datasets.filter((dataset) => {
    if (!needle) return true;
    return [dataset.filename, dataset.file_format, dataset.validation_state, dataset.source]
      .filter((value) => typeof value === "string").join(" ").toLowerCase().includes(needle);
  });
  if (!datasets.length) {
    const row = el("tr");
    const cell = el("td", "", state.datasets.length ? "No datasets match this filter." : "No dataset metadata registered in this project.");
    cell.colSpan = 8;
    row.append(cell);
    body.append(row);
    renderLocalMicrobiomeBundle(generation, projectId);
    return;
  }
  for (const dataset of datasets) {
    const row = el("tr");
    const localCell = el("td", "", "—");
    row.append(
      el("td", "", dataset.filename ?? "unnamed"),
      el("td", "", dataset.file_format ?? "unspecified"),
      el("td", "", `${dataset.size_bytes ?? 0} bytes`),
      el("td", "wb-mono", D.shortSha(dataset.sha256)),
      el("td", "", dataset.validation_state ?? dataset.validation ?? "unvalidated"),
      el("td", "", dataset.source ?? "not recorded"),
      el("td", "", dataset.provider_history_ref ?? "none"),
      localCell
    );
    body.append(row);
    if (state.accessMode !== "session" || !projectId || dataset.file_format !== "fasta" || D.isSample(dataset)) continue;
    localCell.textContent = "Checking local copy…";
    hasLocalDatasetCopy({ projectId, dataset }).then((available) => {
      if (generation !== wbDatasetsRenderGeneration || state.currentProjectId !== projectId || !localCell.isConnected) return;
      localCell.replaceChildren();
      if (!available) {
        localCell.textContent = "No local copy";
        return;
      }
      const params = new URLSearchParams({ project: projectId, dataset: dataset.id });
      const sixteen = el("a", "wb-btn small", "Open in 16S");
      sixteen.href = `16s.html?${params.toString()}`;
      sixteen.setAttribute("data-local-dataset-handoff", "16s");
      const phylo = el("a", "wb-btn small", "Open in phylogenetics");
      phylo.href = `phylo.html?${params.toString()}`;
      phylo.setAttribute("data-local-dataset-handoff", "phylogenetics");
      const remove = el("button", "wb-btn small", "Remove local copy");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        remove.disabled = true;
        try {
          await deleteLocalDatasetCopy({ projectId, datasetId: dataset.id });
          setStatus(`Removed the browser-local copy of ${dataset.filename}. Server metadata and project history were not changed.`);
          renderDatasets();
        } catch (error) {
          remove.disabled = false;
          setStatus(`Could not remove the browser-local copy: ${error.message}`);
        }
      });
      localCell.append(sixteen, document.createTextNode(" "), phylo, document.createTextNode(" "), remove);
    }).catch(() => {
      if (generation === wbDatasetsRenderGeneration && localCell.isConnected) localCell.textContent = "Local copy unavailable";
    });
  }
  renderLocalMicrobiomeBundle(generation, projectId);
}

function renderLocalMicrobiomeBundle(generation, projectId) {
  const host = $("wb-local-bundles");
  if (!host) return;
  host.replaceChildren();
  host.hidden = true;
  if (state.accessMode !== "session" || !projectId || state.isDemoProject) return;
  hasLocalDatasetBundle({ projectId, datasets: state.datasets }).then((manifest) => {
    if (!manifest || generation !== wbDatasetsRenderGeneration || state.currentProjectId !== projectId) return;
    const title = el("h4", "", "Verified microbiome input bundle");
    const note = el("p", "wb-note", "Three registered inputs are stored only in this browser and match the current project metadata. Opening Microbiome restores and rechecks all three SHA-256 values; no analysis is submitted.");
    const ids = Object.fromEntries(Object.entries(manifest.files).map(([role, ref]) => [role, ref.datasetId]));
    const params = new URLSearchParams({
      project: projectId, reads: ids.reads, barcodes: ids.barcodes, metadata: ids.metadata
    });
    const open = el("a", "wb-btn primary", "Open Microbiome with saved inputs");
    open.href = `microbiome.html?${params.toString()}`;
    open.setAttribute("data-local-dataset-handoff", "microbiome");
    const remove = el("button", "wb-btn", "Remove local bundle");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      remove.disabled = true;
      try {
        await deleteLocalDatasetBundle({ projectId });
        setStatus("Removed the browser-local microbiome bundle. Project metadata and analysis history were not changed.");
        renderDatasets();
      } catch (error) {
        remove.disabled = false;
        setStatus(`Could not remove the local microbiome bundle: ${error.message}`);
      }
    });
    host.append(title, note, open, document.createTextNode(" "), remove);
    host.hidden = false;
  }).catch(() => {
    if (generation === wbDatasetsRenderGeneration) host.hidden = true;
  });
}

let wbDatasetFileGeneration = 0;
function wireDatasetFileMetadata() {
  const input = $("wb-ds-file");
  if (!input) return;
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    wbSelectedDatasetFile = file ?? null;
    if (!file) return;
    const generation = ++wbDatasetFileGeneration;
    $("wb-ds-filename").value = file.name;
    $("wb-ds-size").value = String(file.size);
    $("wb-ds-format").value = datasetFormatFromFilename(file.name);
    $("wb-ds-validation").value = "unvalidated";
    $("wb-ds-sha256").value = "";
    const note = $("wb-ds-file-status");
    if (note) note.textContent = "Calculating SHA-256 locally. No file bytes are uploaded or stored.";
    try {
      const metadata = await describeLocalDatasetFile(file);
      if (generation !== wbDatasetFileGeneration) return;
      $("wb-ds-sha256").value = metadata.sha256;
      if (note) note.textContent = "Metadata filled locally. Review it, then register metadata only; the file itself was not uploaded.";
    } catch (error) {
      if (generation !== wbDatasetFileGeneration) return;
      if (note) note.textContent = `${error.message} Filename, size and format were filled where available; no file bytes were uploaded.`;
    }
  });
}

async function registerMicrobiomeBundle(event) {
  event.preventDefault();
  if (!state.currentProjectId || state.isDemoProject) {
    setStatus("Open an editable project before registering a microbiome bundle.");
    return;
  }
  if (state.accessMode !== "session" || !serverMode()) {
    setStatus("Sign in to a server-verified researcher account before registering project microbiome inputs.");
    return;
  }
  const roles = [
    { role: "reads", id: "wb-mb-reads", formats: ["fastq", "fastq.gz"] },
    { role: "barcodes", id: "wb-mb-barcodes", formats: ["fastq", "fastq.gz"] },
    { role: "metadata", id: "wb-mb-metadata", formats: ["tsv", "tab", "txt"] }
  ];
  const selected = {};
  const button = $("wb-mb-register-bundle");
  const note = $("wb-mb-bundle-status");
  button.disabled = true;
  let registeredCount = 0;
  let localCopySaved = false;
  try {
    for (const item of roles) {
      const file = $(item.id).files?.[0];
      if (!file) throw new Error(`Choose the ${item.role} file.`);
      const description = await describeLocalDatasetFile(file);
      if (!item.formats.includes(description.file_format)) {
        throw new Error(`${item.role} must be ${item.formats.join(" or ")}; ${file.name} was detected as ${description.file_format}.`);
      }
      selected[item.role] = { file, description };
    }
    if (note) note.textContent = "Registering all three metadata records in one atomic request. No file bytes are sent to the project registry.";
    const result = await api(`/api/workspace/projects/${encodeURIComponent(state.currentProjectId)}/datasets`, {
      method: "POST",
      body: {
        datasets: roles.map((item) => {
          const { file, description } = selected[item.role];
          return {
            role: item.role,
            filename: description.filename,
            size_bytes: description.size_bytes,
            sha256: description.sha256,
            mime: file.type || "application/octet-stream",
            file_format: description.file_format,
            source: "workbench-microbiome-bundle",
            validation_state: "unvalidated"
          };
        })
      }
    });
    const returned = Array.isArray(result?.datasets) ? result.datasets : [];
    const registered = {};
    for (const item of roles) {
      const entry = returned.find((candidate) => candidate?.role === item.role);
      if (!entry?.dataset?.id) throw new Error("The atomic bundle response did not include the " + item.role + " dataset record.");
      registered[item.role] = { dataset: entry.dataset, file: selected[item.role].file };
    }
    registeredCount = Object.keys(registered).length;
    if (registeredCount !== 3 || result?.count !== 3) {
      throw new Error("The server did not confirm all three microbiome bundle metadata records.");
    }
    let localMessage = "Metadata registered only; no browser-local file copy was kept.";
    if ($("wb-mb-keep-local")?.checked === true) {
      await saveLocalDatasetBundle({ projectId: state.currentProjectId, files: registered });
      localCopySaved = true;
      localMessage = "The three original files are now stored only in this browser. The dataset panel includes a one-click Microbiome link; opening it rechecks ownership and all three SHA-256 values.";
    }
    $("wb-microbiome-bundle-form").reset();
    if (note) note.textContent = "Choose one reads FASTQ, one barcode FASTQ and one metadata TSV/TXT. Local caching is optional and off by default.";
    const projectId = state.currentProjectId;
    await openProject(projectId, { push: false });
    setStatus(`Microbiome bundle registered (3/3 metadata records). ${localMessage} Review and approval are still required before execution.`);
  } catch (error) {
    if (note) note.textContent = error.message;
    if (registeredCount === 3) {
      const localRequested = $("wb-mb-keep-local")?.checked === true;
      const localMessage = localCopySaved
        ? "The browser-local files were saved."
        : (localRequested ? "The browser-local files were not saved." : "No browser-local copy was requested.");
      setStatus(`All three metadata records were registered atomically. ${localMessage} No workflow was submitted. ${error.message}`);
    } else {
      setStatus(`Bundle registration was not confirmed. The server commits all three metadata records together and reuses matching role/checksum records on retry. Retry with the same files after checking the project. No workflow was submitted. ${error.message}`);
    }
  } finally {
    button.disabled = state.isDemoProject || state.accessMode !== "session";
  }
}

async function registerDataset(event) {
  event.preventDefault();
  if (!state.currentProjectId) return;
  if (state.isDemoProject) { setStatus(`${D.SAMPLE_LABEL} data cannot be changed.`); return; }
  const payload = {
    filename: $("wb-ds-filename").value.trim(),
    size_bytes: Number($("wb-ds-size").value),
    sha256: $("wb-ds-sha256").value.trim().toLowerCase(),
    file_format: $("wb-ds-format").value.trim() || "fasta",
    source: $("wb-ds-source").value.trim(),
    validation_state: $("wb-ds-validation").value,
    provider_history_ref: $("wb-ds-provider-ref").value.trim()
  };
  const checked = D.validateDatasetCreate(payload);
  if (checked.error) { setStatus(checked.error); return; }
  const keepLocalCopy = $("wb-ds-keep-local")?.checked === true;
  const selectedFile = wbSelectedDatasetFile;
  let handoffMessage = "No browser-local copy was kept; the server registry stores metadata only.";
  try {
    if (serverMode()) {
      const result = await api(`/api/workspace/projects/${encodeURIComponent(state.currentProjectId)}/datasets`, {
        method: "POST", body: payload
      });
      if (!result?.dataset) throw new Error("Dataset registration returned no dataset record.");
      if (keepLocalCopy) {
        if (state.accessMode !== "session") {
          handoffMessage = "The metadata was registered, but a browser-local copy requires a server-verified researcher session.";
        } else {
          try {
            await saveLocalDatasetCopy({
              projectId: state.currentProjectId,
              dataset: result.dataset,
              file: selectedFile
            });
            handoffMessage = "A verified FASTA copy is kept only in this browser. Use the dataset row to open it in 16S or phylogenetics; nothing was uploaded for this local copy.";
          } catch (error) {
            handoffMessage = `Metadata was registered, but the browser-local copy was not kept: ${error.message}`;
          }
        }
      }
    } else {
      const updated = D.createLocalDataset(state.local, state.currentProjectId, payload);
      if (updated.error) throw new Error(updated.error);
      state.local = updated.state;
      safeSetItem(D.LOCAL_KEY, JSON.stringify(state.local));
    }
    $("wb-dataset-form").reset();
    wbSelectedDatasetFile = null;
    const fileStatus = $("wb-ds-file-status");
    if (fileStatus) fileStatus.textContent = "Choose a local file to calculate metadata, or enter the fields manually. The server registry never receives file bytes.";
    await openProject(state.currentProjectId, { push: false });
    setStatus(`Dataset metadata registered. ${handoffMessage}`);
  } catch (error) { setStatus(`Dataset registration failed: ${error.message}`); }
}

// ------------------------------------------------------------------- analyses

function stateChip(value) {
  const chip = el("span", "wb-chip-static");
  if (value === "succeeded") chip.classList.add("good");
  else if (D.ATTENTION_STATES.includes(value)) chip.classList.add("warn");
  else if (value === "failed") chip.classList.add("bad");
  chip.textContent = String(value ?? "unknown");
  return chip;
}

function renderRuns() {
  const body = $("wb-runs-body");
  body.replaceChildren();
  const runs = [...state.runs].sort((a, b) =>
    String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  if (!runs.length) {
    const row = el("tr");
    const cell = el("td", "", "No run records exist for this project. Nothing was executed by this page.");
    cell.colSpan = 6;
    row.append(cell);
    body.append(row);
    return;
  }
  for (const run of runs) {
    const row = el("tr", D.isAttentionRun(run) ? "needs-attention" : "");
    row.append(el("td", "wb-mono", D.resourceId(run)), el("td", "", run.workflow_name ?? run.workflow_id ?? "unknown"));
    const stateCell = el("td");
    stateCell.append(stateChip(run.state));
    row.append(stateCell);
    row.append(el("td", "", run.created_at ?? "not recorded"));
    row.append(el("td", "", D.isAttentionRun(run) ? "needs attention" : "—"));
    const detailCell = el("td");
    const button = el("button", "wb-btn small wb-row-btn", "View detail");
    button.type = "button";
    button.addEventListener("click", () => openRunDetail(D.resourceId(run)).catch((error) => setStatus(`Run detail failed: ${error.message}`)));
    detailCell.append(button);
    row.append(detailCell);
    body.append(row);
  }
}

async function openRunDetail(id) {
  let run;
  if (state.isDemoProject) run = state.runs.find((item) => D.resourceId(item) === id) ?? null;
  else if (serverMode()) run = (await api(`/api/workspace/runs/${encodeURIComponent(id)}`))?.run ?? null;
  else run = state.local.runs.find((item) => D.resourceId(item) === id) ?? null;
  if (!run) { setStatus("Run not found."); return; }
  state.openRunId = id;
  renderRunDetail(run);
}

function renderRunDetail(run) {
  const target = $("wb-run-fields");
  target.replaceChildren();
  const add = (label, value) => { target.append(el("dt", "", label), el("dd", "", value ?? "not available")); };
  const provenance = run.provenance ?? null;
  add("Run identifier", D.resourceId(run));
  add("Workflow", `${run.workflow_id ?? "unknown"} · version ${run.workflow_version ?? "not recorded"}`);
  add("Scientific objective", run.objective ?? "not recorded");
  add("Input datasets", (run.input_datasets ?? run.input_refs ?? []).map((datasetId) => {
    const found = state.datasets.find((item) => D.resourceId(item) === datasetId);
    return found?.filename ?? datasetId;
  }).join(", ") || "not available");
  add("Parameters", JSON.stringify(run.params ?? {}));
  add("Authoritative state", run.state ?? "unknown");
  add("Derived stages", JSON.stringify(D.workflowStages({
    project: state.currentProject, datasets: state.datasets, runs: [run]
  }).map((stage) => `${stage.label}: ${stage.status}`)));
  add("Execution", `mode ${run.execution_mode ?? "not recorded"}; provider ${run.execution_provider ?? "not recorded"}`);
  add("Artifact retrieval", provenance?.artifact_retrieval_state ?? "not available");
  add("Validation", run.validation?.status ?? run.validation_status ?? "not available");
  add("Tool versions", (provenance?.tools ?? []).length
    ? provenance.tools.map((tool) => `${tool.name ?? "unknown"} ${tool.version ?? "unknown"}`).join("; ") : "not available");
  add("Output artifacts", (run.artifact_refs ?? run.artifacts ?? []).length
    ? (run.artifact_refs ?? run.artifacts).map((artifact) =>
      typeof artifact === "string" ? artifact : (artifact.name ?? artifact.artifact_ref ?? JSON.stringify(artifact))).join("; ") : "not available");
  add("Provenance", provenance
    ? `workflow ${provenance.workflow_id ?? "not recorded"}@${provenance.workflow_version ?? "not recorded"}; input ${provenance.input_sha256 ?? "not recorded"}; output hashes ${(provenance.output_hashes ?? []).length}` : "not available");
  add("Report access", run.report_available ? `${run.report_access ?? "authenticated API"} (authenticated API only)` : "not available");
  if (D.isSample(run)) add("Sample labeling", `${D.SAMPLE_LABEL} — precomputed, never a newly executed analysis`);

  const id = D.resourceId(run);
  const workspaceRecord = serverMode() && D.isWorkspaceRunId(id);
  const legacyJob = serverMode() && D.isStudioRunId(id);
  const link = $("wb-recovery-link");
  const loadButton = $("wb-recovery-load");
  if (workspaceRecord) {
    link.href = `/api/workspace/runs/${encodeURIComponent(id)}`;
    link.textContent = "Workspace run record (authenticated JSON)";
    link.title = "Read-only owner-scoped workspace run detail. Related report, provenance and artifact endpoints are available when stored.";
    loadButton.hidden = false;
    loadButton.textContent = "Load workspace run detail";
  } else if (legacyJob) {
    link.href = `/api/ai/runs/${encodeURIComponent(id)}/recovery`;
    link.textContent = "AI job recovery record (authenticated JSON)";
    link.title = "Read-only owner-authorized recovery record for a legacy job_ run.";
    loadButton.hidden = false;
    loadButton.textContent = "Load recovery response";
  } else {
    link.href = "#";
    link.textContent = "No server recovery endpoint for this local run";
    link.title = "This local run record stays in the browser and has no server recovery endpoint.";
    link.hidden = true;
    loadButton.hidden = true;
  }
  $("wb-recovery-output").hidden = true;
  $("wb-recovery-output").textContent = "";
  $("wb-run-detail").hidden = false;
}

async function loadRecovery() {
  const id = state.openRunId;
  const output = $("wb-recovery-output");
  if (!id) { setStatus("Open a run detail before loading its stored record."); return; }
  let endpoint;
  let label;
  if (serverMode() && D.isWorkspaceRunId(id)) {
    endpoint = `/api/workspace/runs/${encodeURIComponent(id)}`;
    label = "Workspace run detail";
  } else if (serverMode() && D.isStudioRunId(id)) {
    endpoint = `/api/ai/runs/${encodeURIComponent(id)}/recovery`;
    label = "AI job recovery";
  } else {
    output.hidden = false;
    output.textContent = "No server recovery endpoint exists for this local run record. Its state remains in this browser.";
    setStatus("This local run has no server recovery endpoint; no request was sent.");
    return;
  }
  const result = await apiRaw(endpoint);
  output.hidden = false;
  output.textContent = `HTTP ${result.status}\n${JSON.stringify(result.body ?? { error: result.error }, null, 2)}`;
  setStatus(`${label} API returned HTTP ${result.status}; the response above is the real server output.`);
}

// --------------------------------------------------------------- plan inspector

async function inspectPlan() {
  const id = $("wb-plan-id").value.trim();
  const output = $("wb-plan-output");
  output.replaceChildren();
  output.hidden = false;
  if (!D.PLAN_ID_PATTERN.test(id)) {
    output.append(el("p", "wb-note warn", "Enter a valid plan identifier beginning with plan_. No request was made."));
    return;
  }
  const result = await apiRaw(`/api/ai/plans/${encodeURIComponent(id)}`);
  if (!result.ok) {
    output.append(el("p", "wb-note warn", `HTTP ${result.status}: ${result.error}`));
    setStatus(`Plan inspection failed: HTTP ${result.status}: ${result.error}`);
    return;
  }
  const plan = result.body ?? {};
  output.append(el("h4", "", `Plan ${D.resourceId(plan) ?? id}`));
  const facts = el("dl", "wb-kv");
  const add = (label, value) => { facts.append(el("dt", "", label), el("dd", "", value ?? "not available")); };
  add("Intent", plan.intent ?? plan.workflow_type ?? plan.domain ?? "not reported");
  add("Confidence", plan.confidence ?? "not reported");
  add("Status", plan.status ?? plan.plan_status ?? "not reported");
  add("Objective", plan.objective ?? plan.goal ?? "not reported");
  add("Recorded at", D.planTimestamp(plan));
  output.append(facts);
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  output.append(el("h4", "", `Steps (${steps.length})`));
  const stepList = el("ul", "wb-list compact");
  for (const step of steps) {
    stepList.append(el("li", "", typeof step === "string" ? step
      : `${step.id ?? ""} ${step.tool_id ?? "no tool id"} — ${step.why ?? step.rationale ?? "no rationale recorded"}`));
  }
  if (!steps.length) stepList.append(el("li", "", "No steps are recorded in this plan."));
  output.append(stepList);
  const questions = Array.isArray(plan.clarifying_questions) ? plan.clarifying_questions : [];
  if (questions.length) {
    output.append(el("h4", "", "Clarifying questions"));
    const questionList = el("ul", "wb-list compact");
    for (const question of questions) questionList.append(el("li", "", String(question)));
    output.append(questionList);
  }
  const limitations = Array.isArray(plan.limitations) ? plan.limitations : [];
  if (limitations.length) output.append(el("p", "wb-note", limitations.slice(0, 6).join(" ")));
  setStatus(`Plan ${id} read from the authenticated API. Nothing was submitted or approved.`);
}

// --------------------------------------------------------------------- results

function renderResults() {
  const list = $("wb-results-list");
  list.replaceChildren();
  // In server mode the DTO's results object is authoritative. It never
  // substitutes the labelled public demo for an owned private run.
  const target = D.workflowResultsTarget(state.workflow);
  if (target) {
    const params = new URLSearchParams(target.slice(target.indexOf("?") + 1));
    const runId = params.get("run_id") ?? "unknown run";
    const isDemo = runId === state.workflow?.results?.public_demo_run_id;
    const item = el("li");
    item.append(document.createTextNode(`${isDemo ? "Labelled public demonstration run — not a new result for your project. " : "Owned stored job result. "}${runId} · stored result to verify in Studio`));
    const link = el("a", "", "Open in Microbiome Results Studio");
    link.href = D.withProjectParam(target, state.currentProjectId);
    item.append(document.createTextNode(" · "), link);
    list.append(item);
    return;
  }
  const workspaceRunId = D.workflowWorkspaceRunId(state.workflow);
  if (workspaceRunId) {
    const run = state.runs.find((item) => D.resourceId(item) === workspaceRunId);
    const item = el("li");
    item.append(document.createTextNode(`Project run record ${workspaceRunId} · ${run?.state ?? "state not reported"}. This is not a Studio job_ result.`));
    const button = el("button", "wb-btn small", "View project run detail");
    button.type = "button";
    button.addEventListener("click", () => {
      selectView("analyses");
      openRunDetail(workspaceRunId).catch((error) => setStatus(`Run detail failed: ${error.message}`));
    });
    item.append(document.createTextNode(" · "), button);
    list.append(item);
    return;
  }
  const succeeded = state.runs.filter((run) => run.state === "succeeded");
  if (!succeeded.length) {
    list.append(el("li", "", "No succeeded run exists in this project; there is no stored result to open."));
    return;
  }
  for (const run of succeeded) {
    const id = D.resourceId(run);
    const item = el("li", D.isSample(run) ? "sample" : "");
    item.append(document.createTextNode(`${D.isSample(run) ? `${D.SAMPLE_LABEL} — ` : ""}${id} · ${run.workflow_id ?? "workflow not recorded"}`));
    if (D.isStudioRunId(id)) {
      const link = el("a", "", "Open in Microbiome Results Studio");
      link.href = D.withProjectParam(`microbiome-studio.html?run_id=${encodeURIComponent(id)}`, state.currentProjectId);
      item.append(document.createTextNode(" · "), link);
      item.append(document.createTextNode(" (genuine stored result reference)"));
    } else {
      item.append(document.createTextNode(" · this project run_ record is not a Studio job_ result; inspect it through the Workbench run detail, report, provenance and artifact endpoints."));
    }
    list.append(item);
  }
}

function openResultFromInput() {
  const id = $("wb-results-run-input").value.trim();
  const note = $("wb-results-note");
  if (!D.isStudioRunId(id)) {
    note.textContent = "Invalid result reference. Enter a job_ id followed by 16 lowercase hexadecimal characters; no navigation occurred and no demo result was substituted.";
    return;
  }
  note.textContent = `Opening the Results Studio for ${id}. Charts and exports remain in that page.`;
  window.location.href = D.withProjectParam(`microbiome-studio.html?run_id=${encodeURIComponent(id)}`, state.currentProjectId);
}

function renderActivity() {
  const list = $("wb-activity-list");
  list.replaceChildren();
  const project = state.currentProject;
  setText("wb-activity-meta", project
    ? `created ${project.created_at ?? "not recorded"} · updated ${project.updated_at ?? "not recorded"} · ${state.runs.length} run record(s)`
    : "no project open");
  const entries = [...state.runs].sort((a, b) =>
    String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  if (!entries.length) { list.append(el("li", "", "No run activity recorded for this project.")); return; }
  for (const run of entries) {
    const item = el("li", D.isAttentionRun(run) ? "attention" : (D.isSample(run) ? "sample" : ""));
    item.textContent = `${run.created_at ?? "no date"} · ${D.resourceId(run)} · ${run.state ?? "unknown"} · ${run.workflow_id ?? "unknown workflow"}${D.isAttentionRun(run) ? " · needs attention" : ""}${D.isSample(run) ? ` · ${D.SAMPLE_LABEL}` : ""}`;
    list.append(item);
  }
}

// ------------------------------------------------------------------ assistant

function timeline(label, tone, lines) {
  const list = $("wb-assistant-timeline");
  const item = el("li");
  item.append(el("span", `wb-provenance${tone ? ` ${tone}` : ""}`, label));
  for (const line of lines) item.append(el("p", "", line));
  list.append(item);
  while (list.children.length > 30) list.firstElementChild.remove();
  list.scrollTop = list.scrollHeight;
}

function renderAssistantContext(context) {
  const project = context?.project ?? state.currentProject ?? {};
  setText("wb-ctx-name", project.name ?? "No context loaded.");
  setText("wb-ctx-meta", `access ${context?.access ?? "not available"} · dataset records ${context?.datasets?.length ?? "not available"} · runs ${context?.runs?.length ?? "not available"} · provider ${context?.provider?.available === true ? "reported available" : "not available"}`);
  const datasets = $("wb-ctx-datasets");
  const runs = $("wb-ctx-runs");
  datasets.replaceChildren();
  runs.replaceChildren();
  for (const dataset of (context?.datasets ?? []).slice(0, 8)) {
    datasets.append(el("li", "", `${dataset.id ?? "unknown"} · ${dataset.filename ?? "unnamed"} · ${dataset.validation_state ?? "unvalidated"}`));
  }
  if (!datasets.childElementCount) datasets.append(el("li", "", "No verified dataset facts returned."));
  for (const run of (context?.runs ?? []).slice(0, 8)) {
    runs.append(el("li", "", `${run.id ?? "unknown"} · ${run.state ?? "unknown"} · ${run.workflow_id ?? "unknown"}`));
  }
  if (!runs.childElementCount) runs.append(el("li", "", "No verified run facts returned."));
}

async function loadAssistant(projectId) {
  if (!projectId || state.assistantLoadedFor === projectId) return;
  state.assistantLoadedFor = projectId;
  $("wb-assistant-timeline").replaceChildren();
  // The deterministic endpoints require a verified human session. In local or
  // operator mode a request would deterministically 400/503, so do not send it.
  const readyForApi = serverMode() && state.accessMode === "session";
  let status, identity, context, orchestration;
  if (readyForApi) {
    [status, identity, context, orchestration] = await Promise.all([
      apiRaw("/api/assistant/status"),
      apiRaw("/api/assistant/identity"),
      apiRaw(`/api/assistant/context?project=${encodeURIComponent(projectId)}`),
      apiRaw("/api/assistant/orchestration/status")
    ]);
  } else {
    const unavailable = (message) => ({ ok: false, status: 0, error: message, body: null });
    const message = "requires a verified researcher session; no request was sent";
    status = unavailable(message);
    identity = unavailable(message);
    context = unavailable(message);
    orchestration = unavailable(message);
  }
  const a = state.assistant;
  a.status = status.body;
  a.identity = identity.body;
  a.context = context.body;
  a.provider = status.ok && status.body?.available === true;
  a.contextOk = context.ok;
  a.human = readyForApi && identity.ok && identity.body?.authenticated === true;

  const banner = $("wb-assistant-banner");
  if (!readyForApi) {
    banner.textContent = `Deterministic Q&A and structured orchestration require a verified researcher session (current mode: ${modeName()}). No assistant request was sent; nothing was generated.`;
  } else if (!status.ok && !context.ok) {
    banner.textContent = `Assistant APIs are unavailable (status HTTP ${status.status}; context HTTP ${context.status}). Deterministic Q&A is disabled. Nothing was generated or simulated.`;
  } else if (!a.human) {
    const detail = identity.ok ? "a verified human session is required" : `identity check returned HTTP ${identity.status}: ${identity.error}`;
    banner.textContent = `Deterministic Q&A is disabled: ${detail}. Open the full research assistant with this project for the real availability state.`;
  } else if (a.provider) {
    banner.textContent = "A real model provider is reported as available. Any generated text is unverified phrasing, not a measurement.";
  } else {
    banner.textContent = status.body?.notice || "No authorized model provider is configured. Deterministic question briefs only; nothing is generated.";
  }
  setText("wb-orch-status", !readyForApi
    ? "Structured orchestration requires a verified researcher session; no provider status was requested."
    : orchestration.ok
      ? `Orchestration provider status: ${orchestration.body?.available === true ? "reported available" : (orchestration.body?.notice || "no authorized provider")}`
      : `Orchestration status unavailable (HTTP ${orchestration.status}: ${orchestration.error}).`);

  if (context.ok) renderAssistantContext(context.body);
  else {
    renderAssistantContext(null);
    if (readyForApi) timeline("Verified app facts · error", "error", [`Context request failed (HTTP ${context.status}: ${context.error}). No project facts were substituted.`]);
  }

  const input = $("wb-assistant-input");
  input.disabled = !(a.human && a.contextOk);
  $("wb-assistant-ask").disabled = input.disabled;
  input.placeholder = input.disabled ? "Deterministic Q&A not authorized in this access mode" : "Ask about this project";
  $("wb-assistant-full").href = D.withProjectParam("research-assistant.html", projectId);

  const orchRun = $("wb-orch-run");
  orchRun.disabled = !(a.human && a.contextOk);
  const flagshipButton = $("wb-orch-flagship");
  if (flagshipButton) flagshipButton.disabled = orchRun.disabled;
  const autoPlanButton = $("wb-orch-auto");
  if (autoPlanButton) autoPlanButton.disabled = orchRun.disabled;
  const orchOutput = $("wb-orch-output");
  orchOutput.replaceChildren();
  orchOutput.hidden = !orchRun.disabled;
  if (orchRun.disabled) {
    orchOutput.append(el("p", "wb-note warn",
      "Structured orchestration requires a verified researcher session and a loaded project context. No request was sent. Open the full research assistant with this project for the real availability state."));
  }

  const suggestions = $("wb-assistant-suggestions");
  suggestions.replaceChildren();
  const actions = SUGGESTED_QUESTIONS.concat(["Request a structured plan proposal"]);
  for (const question of actions) {
    const button = el("button", "wb-btn small", question);
    button.type = "button";
    button.addEventListener("click", () => question.startsWith("Request a structured") ? draftPlan() : askQuestion(question));
    suggestions.append(button);
  }
  const succeeded = state.runs.find((run) => D.isStudioRunId(D.resourceId(run)) && run.state === "succeeded");
  if (succeeded) {
    const button = el("button", "wb-btn small", "Interpret a stored result");
    button.type = "button";
    button.addEventListener("click", () => interpretResult(D.resourceId(succeeded)));
    suggestions.append(button);
  }
}

function assistantReady() {
  if (!state.assistant.human || !state.assistant.contextOk || !state.currentProjectId) {
    setStatus("Deterministic Q&A requires a verified human session and a loaded project context. Open the full research assistant for the real availability state.");
    return false;
  }
  return true;
}

async function askQuestion(question) {
  if (!assistantReady()) return;
  timeline("Verified app facts · request", "", [`Question: ${question}`]);
  const result = await apiRaw("/api/assistant/questions", {
    method: "POST", body: { question, project: state.currentProjectId }
  });
  if (!result.ok) {
    timeline("Error", "error", [`Question brief failed (HTTP ${result.status}: ${result.error}). No brief was invented.`]);
    setStatus(`Question brief failed: HTTP ${result.status}: ${result.error}`);
    return;
  }
  const body = result.body ?? {};
  const evidence = [...(body.evidence?.from_project ?? []), ...(body.evidence?.from_dataset ?? [])]
    .slice(0, 8).map((entry) => `${entry.field}: ${entry.value}`);
  timeline("Verified app facts · deterministic brief", "", [
    `Question kind: ${body.question_kind ?? "unknown"}`,
    `Intent: ${(body.wants ?? []).join("; ") || "not reported"}`,
    `Evidence: ${evidence.join("; ") || "none returned"}`,
    `Missing: ${(body.missing_information ?? []).slice(0, 5).join("; ") || "none reported"}`,
    `Clarifying questions: ${(body.clarifying_questions ?? []).join(" ") || "none returned"}`,
    body.epistemic_note ?? ""
  ].filter(Boolean));
  setStatus("Deterministic question brief received from the existing assistant API.");
}

async function draftPlan() {
  if (!assistantReady()) return;
  const question = $("wb-assistant-input").value.trim()
    || "What method is appropriate for this project, and what is missing?";
  timeline("Verified app facts · request", "", [`Plan question: ${question}`]);
  const result = await apiRaw("/api/assistant/plans", {
    method: "POST", body: { question, project: state.currentProjectId }
  });
  if (!result.ok) {
    timeline("Error", "error", [`Plan proposal failed (HTTP ${result.status}: ${result.error}). No plan was invented.`]);
    setStatus(`Plan proposal failed: HTTP ${result.status}: ${result.error}`);
    return;
  }
  const body = result.body ?? {};
  const steps = (body.steps ?? []).slice(0, 6).map((step) =>
    `${step.tool_id ?? "unbound step"} — availability ${step.availability ?? "unknown"}; ${step.why ?? "no rationale"}`);
  const tools = (body.method_alternatives ?? []).slice(0, 4).map((item) => `${item.method}: ${item.difference ?? ""}`);
  timeline("Verified app facts · unsubmitted plan proposal", "", [
    `Status: ${body.status ?? body.plan_status ?? "not reported"}; submitted: ${body.execution?.submitted ?? "not reported"}; approval required: ${body.execution?.requires_approval ?? "not reported"}`,
    `Proposed steps: ${steps.join("; ") || "none proposed"}`,
    `Tool recommendations: ${tools.join("; ") || "none returned"}`,
    `Clarifying questions: ${(body.clarifying_questions ?? []).slice(0, 6).join(" ") || "none returned"}`,
    body.execution?.note ?? ""
  ].filter(Boolean));
  setStatus("Plan proposal received. Approval is performed in the AI research workspace; nothing was submitted.");
}

async function interpretResult(runId) {
  if (!assistantReady()) return;
  if (!D.isStudioRunId(runId)) {
    setStatus("Stored-result interpretation needs a job_ result reference; nothing was requested.");
    return;
  }
  timeline("Scientific evidence · request", "", [`Stored run: ${runId}`]);
  const result = await apiRaw("/api/assistant/interpret", { method: "POST", body: { run_id: runId } });
  if (!result.ok) {
    timeline("Error", "error", [`Interpretation failed (HTTP ${result.status}: ${result.error}). No scientific fields were substituted.`]);
    setStatus(`Interpretation failed: HTTP ${result.status}: ${result.error}`);
    return;
  }
  const body = result.body ?? {};
  if (body.status === "not_available") {
    timeline("Scientific evidence · unavailable", "", [body.answer_scope ?? "No stored result available."]);
    return;
  }
  timeline("Scientific evidence · stored result", "", [
    body.answer_scope ?? "",
    `Observations: ${(body.observations ?? []).slice(0, 4).join("; ") || "none returned"}`,
    `Reported statistical findings: ${(body.statistical_findings ?? []).map((item) => `${item.label}: ${item.value}`).join("; ") || "none reported; no test was run by this page"}`,
    `Evidence present: ${(body.evidence ?? []).slice(0, 6).map((entry) => `${entry.field}: ${entry.value}`).join("; ") || "none returned"}`,
    `Limitations: ${(body.limitations ?? []).slice(0, 4).join("; ") || "none returned"}`
  ].filter(Boolean));
  setStatus(`Interpretation read from the genuine stored result ${runId}; nothing was executed.`);
}

let orchestrationInFlight = false;

async function runOrchestration({ automatic = false } = {}) {
  if (orchestrationInFlight) return;
  const output = $("wb-orch-output");
  const runButton = $("wb-orch-run");
  const followups = $("wb-orch-followups");
  const orchStatus = $("wb-orch-status");
  if (!assistantReady()) {
    output.hidden = false;
    output.replaceChildren();
    output.append(el("p", "wb-note warn",
      "Structured orchestration requires a verified researcher session and a loaded project context. No request was sent."));
    if (followups) followups.replaceChildren();
    return;
  }
  let question = $("wb-orch-question").value.trim();
  if (automatic) {
    const selectedDataset = chooseDefaultDataset(state.datasets);
    question = buildAutomaticPlanQuestion({
      project: state.currentProject,
      dataset: selectedDataset
    });
    $("wb-orch-question").value = question;
  }
  if (!question) { setStatus("Enter a question for structured orchestration."); return; }

  // ---- loading state (always restored in `finally`) --------------------
  const wasDisabled = runButton.disabled;
  const previousOrchStatus = orchStatus?.textContent ?? "";
  const autoPlanButton = $("wb-orch-auto");
  const wasAutoPlanDisabled = autoPlanButton?.disabled ?? true;
  orchestrationInFlight = true;
  runButton.disabled = true;
  if (autoPlanButton) autoPlanButton.disabled = true;
  output.setAttribute("aria-busy", "true");
  output.hidden = false;
  output.replaceChildren(el("p", "wb-note wb-orch-loading", "Requesting structured plan…"));
  if (followups) followups.replaceChildren();
  setStatus("Requesting structured plan…");
  setText("wb-orch-status", "Requesting structured plan…");

  try {
    timeline("Verified app facts · request", "", [`Structured question: ${question}`]);
    let result;
    try {
      const body = { question, project: state.currentProjectId };
      const resultRunInput = $("wb-orch-result-run")?.value?.trim();
      if (resultRunInput && D.isStudioRunId(resultRunInput)) body.result_run = resultRunInput;
      else if (typeof state.openRunId === "string" && D.isStudioRunId(state.openRunId)) body.result_run = state.openRunId;
      result = await apiRaw("/api/assistant/orchestration/reason", {
        method: "POST", body
      });
    } catch (error) {
      result = { ok: false, status: 0, error: `Request failed: ${error?.message ?? error}`, body: null };
    }

    // ---- honest error path: typed error + provider availability ---------
    if (!result.ok && !result.body?.app_state) {
      const body = result.body ?? {};
      output.replaceChildren();
      output.hidden = false;
      const errorSection = document.createElement("section");
      errorSection.className = "wb-orch-section wb-orch-error";
      const heading = document.createElement("h5");
      heading.textContent = "Structured plan failed";
      errorSection.append(heading);
      errorSection.append(el("p", "wb-note warn",
        `Request failed: HTTP ${result.status ?? "?"}. ${result.error || body.error || "No detail returned."}`));
      errorSection.append(el("p", "wb-note",
        `Model provider: ${body.available === true ? "reported available" : "not available"}. No model-generated answer, no substituted app facts; nothing was submitted, approved or executed. Try again later or ask a deterministic question below.`));
      output.append(errorSection);
      timeline("Error", "error", [`Structured plan failed (HTTP ${result.status}: ${result.error}). No text was generated.`]);
      setStatus(`Structured plan failed: HTTP ${result.status}: ${result.error}`);
      return;
    }

    // ---- structured rendering (server facts vs model phrasing) ----------
    const body = result.body ?? {};
    const app = body.app_state ?? {};
    // The DTO returns `generated` as an object only when a provider replied.
    // Its text is genuinely model-authored, so it is shown under an unverified
    // label and kept distinct from server facts. `generated: false` omits it.
    const generatedView = D.orchestrationGeneratedView(body);
    if (generatedView) timeline(generatedView.label, generatedView.tone, generatedView.lines);
    renderOrchestration(output, body, question);
    // 503 / unavailable-with-app_state: keep server/catalog timeline + app
    // facts, render verified app facts + "no model generated", never invent.
    timeline("Verified app facts · server/catalog state", "", [
      `Plan status: ${app.plan?.status ?? "not reported"} · catalog ${app.catalog_version ?? "not reported"}`,
      `Context sources: ${(app.context_sources ?? []).join("; ") || "none reported"}`,
      `Catalog-checked steps: ${(app.plan?.steps ?? []).map((step) => `${step.tool_id} (${step.status ?? "unknown"})`).join("; ") || "none proposed"}`,
      ...(!result.ok || !generatedView ? ["no model generated; verified app facts only"] : []),
      body.notice ?? "Nothing was submitted, approved or executed."
    ].filter(Boolean));
    renderOrchestrationFollowUps(followups, body);
    setStatus(`Structured orchestration returned HTTP ${result.status}. Approval is performed in the AI research workspace; nothing was submitted, approved or executed.`);
  } finally {
    // Always restore interactive state, even on error.
    orchestrationInFlight = false;
    runButton.disabled = wasDisabled;
    if (autoPlanButton) autoPlanButton.disabled = wasAutoPlanDisabled;
    output.setAttribute("aria-busy", "false");
    setText("wb-orch-status", previousOrchStatus);
  }
}

// --------------------------------------------------- structured plan render
// Pure DOM building: document.createElement + textContent + el()/setText only.
// No HTML string injection. Model-authored text is always labelled unverified and is
// never rendered as app facts, scientific evidence, approval or consent.

function orchSection(parent, titleText, className = "") {
  const section = document.createElement("section");
  section.className = `wb-orch-section${className ? ` ${className}` : ""}`;
  const heading = document.createElement("h5");
  heading.textContent = titleText;
  section.append(heading);
  parent.append(section);
  return section;
}

function orchBadge(className, text) {
  return el("span", `wb-orch-badge ${className}`, text);
}

function scalarText(value) {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  return null; // only scalars are rendered; nothing nested is invented
}

function renderOrchestration(output, body, question = "") {
  output.replaceChildren();
  output.hidden = false;
  const view = D.orchestrationPlanView(body);
  const generatedView = D.orchestrationGeneratedView(body);
  const generated = body?.generated && typeof body.generated === "object" && !Array.isArray(body.generated) ? body.generated : null;

  // ---- header: provider availability + provenance ----------------------
  const header = document.createElement("header");
  header.className = "wb-orch-header";
  const title = document.createElement("h5");
  title.id = "wb-orch-header";
  title.textContent = "Structured plan";
  header.append(title);
  const providerAvailable = body?.available === true;
  header.append(el("p", "wb-orch-provider",
    `Model provider: ${providerAvailable ? "reported available" : "not available"} · service ${generated?.provider ?? body?.provider ?? "not reported"}`));
  const provenance = document.createElement("p");
  provenance.className = "wb-orch-provenance";
  provenance.textContent =
    `Service ${generated?.provider ?? body?.provider ?? "not reported"} · ` +
    `model ${generated?.model ?? "not reported"} · ` +
    `generated ${generated?.generated_at ?? body?.generated_at ?? "not reported"}`;
  header.append(provenance);
  const badges = el("div", "wb-orch-badges");
  badges.append(orchBadge("verified", "verified app facts"));
  badges.append(orchBadge("generated", "model-generated · unverified"));
  badges.append(orchBadge("unexecutable", "unexecutable proposal"));
  if (generated?.test_double === true) badges.append(orchBadge("unexecutable", "test double"));
  if (!generated) badges.append(orchBadge("rejected", "no model generated"));
  header.append(badges);
  output.append(header);
  setText("wb-orch-header", "Structured plan");

  // ---- evidence considered (compact, expandable) -----------------------
  const evidenceSection = orchSection(output, "Evidence considered", "wb-orch-evidence");
  const evidenceDetails = document.createElement("details");
  evidenceDetails.className = "wb-orch-evidence-details";
  const evidenceSummary = document.createElement("summary");
  evidenceSummary.textContent = "Evidence considered (expand)";
  evidenceDetails.append(evidenceSummary);
  const evidenceList = el("ul", "wb-orch-list wb-orch-evidence-list");
  const contextObs = Array.isArray(view?.context?.result_observations) ? view.context.result_observations : [];
  for (const item of contextObs) {
    const li = document.createElement("li");
    li.textContent = `Verified evidence: ${item}`;
    evidenceList.append(li);
  }
  const generatedObs = Array.isArray(generated?.dataset_observations) ? generated.dataset_observations : [];
  for (const item of generatedObs) {
    const li = document.createElement("li");
    li.textContent = `Model-noted observation (unverified): ${item}`;
    evidenceList.append(li);
  }
  const generatedSources = Array.isArray(generated?.sources_evidence) ? generated.sources_evidence : [];
  for (const item of generatedSources) {
    const li = document.createElement("li");
    li.textContent = `Source noted by the model (unverified): ${item?.ref ?? "unknown"}${item?.note ? ` — ${item.note}` : ""}`;
    evidenceList.append(li);
  }
  if (!evidenceList.childElementCount) {
    const li = document.createElement("li");
    li.textContent = "No evidence observations returned; nothing was invented.";
    evidenceList.append(li);
  }
  evidenceDetails.append(evidenceList);
  evidenceSection.append(evidenceDetails);

  // ---- scientific interpretation (AI-generated, unverified) ------------
  const generatedSection = orchSection(output, "Scientific interpretation (AI-generated, unverified)", "wb-orch-generated");
  generatedSection.append(el("p", "wb-note",
    "Model-generated phrasing only. NOT verified app facts, NOT scientific evidence, NOT approval or consent; nothing was submitted or executed."));
  if (generatedView) {
    generatedSection.append(orchBadge("generated", generatedView.label));
    for (const line of generatedView.lines) generatedSection.append(el("p", "wb-orch-generated-line", line));
    if (generatedView.test_double) generatedSection.append(el("p", "wb-note warn", `Test double: ${generatedView.test_double_label ?? "not a real AI model; offline fixture only"}`));
    if (generatedView.evidence_status) generatedSection.append(el("p", "wb-note", `evidence_status: ${generatedView.evidence_status}`));
  } else {
    generatedSection.append(el("p", "wb-note warn", "no model generated; verified app facts only."));
  }

  // ---- what the data shows (verified app facts) ------------------------
  const factsSection = orchSection(output, "What the data shows (verified app facts)", "wb-orch-verified");
  factsSection.append(orchBadge("verified", "server/catalog state"));
  if (view) {
    const facts = el("ul", "wb-orch-list");
    const addFact = (label, value) => { const li = document.createElement("li"); li.textContent = `${label}: ${value}`; facts.append(li); };
    addFact("Plan status", view.plan_status ?? "not reported");
    addFact("Tool catalog", view.catalog_version ?? "not reported");
    addFact("Context sources", view.context_sources.join("; ") || "none reported");
    addFact("Context shortened", view.context_truncated ? "yes" : "no");
    addFact("Question type", view.question_kind ?? "not reported");
    addFact("Dataset", view.dataset_id ?? "none bound");
    addFact("Objective", view.objective ?? "not reported");
    addFact("Structured reply", view.validation?.valid === true
      ? "validated" : (view.validation?.model_response_received === true ? "did not validate" : "not received"));
    factsSection.append(facts);
  } else {
    factsSection.append(el("p", "wb-note warn", "No verified app_state returned; nothing was substituted."));
  }

  // ---- proposed analysis steps -----------------------------------------
  const stepsSection = orchSection(output, "Proposed analysis steps", "wb-orch-steps");
  stepsSection.append(el("p", "wb-note", "Every step is an unexecutable proposal; nothing is approved, submitted or executed."));
  const steps = view?.steps ?? [];
  if (!steps.length) {
    stepsSection.append(el("p", "wb-note", "No catalog-checked steps proposed."));
  }
  for (const step of steps) {
    const card = document.createElement("article");
    card.className = "wb-orch-step";
    const head = document.createElement("h6");
    head.textContent = `${step.id ?? "step"} · ${step.tool_id ?? "unbound tool"}`;
    card.append(head);
    const chips = el("div", "wb-orch-badges");
    chips.append(orchBadge("unexecutable", "unexecutable proposal"));
    chips.append(orchBadge("verified", `plan status: ${step.status ?? "unknown"}`));
    chips.append(orchBadge("verified", `catalog: ${step.catalog_availability ?? "unknown"}`));
    chips.append(orchBadge("verified", `listed as available: ${step.available === true}`));
    if (step.external_egress === true || step.consent_required === true) chips.append(orchBadge("consent", "external service · separate scoped consent required"));
    card.append(chips);
    // params: scalars only
    const params = step.params && typeof step.params === "object" && !Array.isArray(step.params) ? step.params : {};
    const paramEntries = Object.entries(params).map(([key, value]) => [key, scalarText(value)]).filter(([, value]) => value !== null);
    card.append(el("p", "wb-note", `Parameters: ${paramEntries.map(([key, value]) => `${key}=${value}`).join(", ") || "none"}`));
    const missing = Array.isArray(step.missing_prerequisites) ? step.missing_prerequisites : [];
    card.append(el("p", "wb-note", `Still needed: ${missing.join("; ") || "none reported"}`));
    const stepLimits = Array.isArray(step.limitations) ? step.limitations : [];
    if (stepLimits.length) card.append(el("p", "wb-note", `Limits: ${stepLimits.join("; ")}`));
    stepsSection.append(card);
  }

  // ---- tool explanation (catalog + model-authored why) -----------------
  const toolSection = orchSection(output, "Tool explanation", "wb-orch-tools");
  const toolFacts = el("ul", "wb-orch-list");
  const seenTools = new Set();
  for (const step of steps) {
    if (!step.tool_id || seenTools.has(step.tool_id)) continue;
    seenTools.add(step.tool_id);
    const li = document.createElement("li");
    li.textContent =
      `${step.tool_id} · purpose (tool catalog): ${step.tool_purpose ?? "not reported"} · ` +
      `limits (tool catalog): ${(step.tool_limitations ?? []).join("; ") || (Array.isArray(step.limitations) ? step.limitations.join("; ") : "") || "none reported"}`;
    toolFacts.append(li);
  }
  if (seenTools.size) toolSection.append(toolFacts);
  else toolSection.append(el("p", "wb-note", "No catalog tool purpose available."));
  // generated recommendations are model-authored phrasing
  const whyList = el("ul", "wb-orch-list wb-orch-generated-why");
  for (const rec of Array.isArray(generated?.tool_recommendations) ? generated.tool_recommendations : []) {
    const li = document.createElement("li");
    li.textContent = `Model-authored reason (unverified): ${rec?.tool_id ?? "unknown"}: ${rec?.why ?? ""}`;
    whyList.append(li);
  }
  if (whyList.childElementCount) {
    toolSection.append(el("p", "wb-note", "The reasons below are model-authored, not tool-catalog facts."));
    toolSection.append(whyList);
  }

  // ---- missing information ---------------------------------------------
  const missingSection = orchSection(output, "Missing information", "wb-orch-missing");
  const missingList = el("ul", "wb-orch-list");
  const addMissing = (text) => { const li = document.createElement("li"); li.textContent = text; missingList.append(li); };
  for (const input of view?.required_inputs ?? []) addMissing(`Required input: ${input}`);
  for (const step of steps) for (const miss of (Array.isArray(step.missing_prerequisites) ? step.missing_prerequisites : [])) addMissing(`${step.tool_id ?? "step"}: ${miss}`);
  for (const question of view?.clarifying_questions ?? []) addMissing(`Question to clarify: ${question}`);
  if (!missingList.childElementCount) addMissing("none reported; inputs are still verified before approval");
  missingSection.append(missingList);

  // ---- what cannot yet be concluded ------------------------------------
  const cannotSection = orchSection(output, "What cannot yet be concluded", "wb-orch-cannot");
  const cannotList = el("ul", "wb-orch-list");
  const addCannot = (text) => { const li = document.createElement("li"); li.textContent = text; cannotList.append(li); };
  for (const input of view?.required_inputs ?? []) addCannot(`Required input not yet supplied: ${input}`);
  for (const step of steps) for (const miss of (Array.isArray(step.missing_prerequisites) ? step.missing_prerequisites : [])) addCannot(`${step.tool_id ?? "step"}: ${miss}`);
  for (const limitation of (Array.isArray(view?.limitations) ? view.limitations : [])) addCannot(`Limit: ${limitation}`);
  if (generated?.limitations) for (const limitation of (Array.isArray(generated.limitations) ? generated.limitations : [])) addCannot(`Model-noted limit (unverified): ${limitation}`);
  if (!cannotList.childElementCount) addCannot("none reported; inputs are still verified before approval");
  cannotSection.append(cannotList);

  // ---- suggested next analyses -----------------------------------------
  const suggestedSection = orchSection(output, "Suggested next steps (suggested next analyses)", "wb-orch-suggested");
  const suggestedList = el("ul", "wb-orch-list");
  const followupQuestions = D.orchestrationFollowUps(body, 6);
  for (const question of followupQuestions) {
    const li = document.createElement("li");
    li.textContent = question;
    suggestedList.append(li);
  }
  if (!suggestedList.childElementCount) suggestedList.append(el("li", "", "No suggested follow-up questions returned."));
  suggestedSection.append(suggestedList);

  // ---- execution status -------------------------------------------------
  const executionSection = orchSection(output, "Execution status", "wb-orch-execution");
  const execution = view?.execution ?? {};
  const execList = el("ul", "wb-orch-list");
  const addExec = (text) => { const li = document.createElement("li"); li.textContent = text; execList.append(li); };
  addExec("Submitted to an execution provider: no");
  addExec(`Approval required: ${execution.requires_approval === true ? "yes" : "no"}`);
  addExec(`Separate consent required: ${execution.consent_required === true ? "yes" : "no"}`);
  addExec(`Approval happens in: ${execution.approval_via === "existing plan approval UI" ? "the AI research workspace" : (execution.approval_via ?? "the AI research workspace")}`);
  executionSection.append(execList);
  executionSection.append(el("p", "wb-note", execution.notice ?? body?.notice ?? "Nothing was submitted, approved or executed. Approval happens only through the existing plan approval UI; external egress needs separate, scoped consent. A model message is never approval or consent."));
  executionSection.append(el("p", "wb-orch-approval", "Approval happens in the AI research workspace; a model message is never approval or consent."));
  executionSection.append(el("p", "wb-orch-approved-none", "Approved work: none"));
  executionSection.append(el("p", "wb-orch-executed-none", "Executed work: none"));
  executionSection.append(el("p", "wb-orch-submitted-none", "Submitted work: none"));

  // ---- rejected by validation ------------------------------------------
  const rejectedSection = orchSection(output, "Rejected by validation", "wb-orch-rejected");
  const rejectedTools = view?.rejected_tools ?? [];
  const rejectedParams = view?.rejected_params ?? [];
  const rejectedSources = view?.rejected_sources ?? [];
  const rejectedList = el("ul", "wb-orch-list");
  for (const tool of rejectedTools) {
    const li = document.createElement("li");
    li.textContent = `Tool not accepted: ${tool?.tool_id ?? "unknown"} · ${tool?.reason ?? tool?.reason_code ?? "not accepted"}`;
    rejectedList.append(li);
  }
  for (const param of rejectedParams) {
    const li = document.createElement("li");
    li.textContent = `Parameter not accepted: ${param?.tool_id ?? "unknown"}.${param?.key ?? "?"} · ${param?.reason ?? "not accepted"}`;
    rejectedList.append(li);
  }
  for (const source of rejectedSources) {
    const li = document.createElement("li");
    li.textContent = `Source not accepted: ${source?.reason_code ?? source?.reason ?? "not accepted"}`;
    rejectedList.append(li);
  }
  if (!rejectedList.childElementCount) rejectedList.append(el("li", "", "none rejected"));
  rejectedSection.append(orchBadge("rejected", `observations not matched to supplied context: ${view?.ungrounded_observations_count ?? 0}`));
  rejectedSection.append(rejectedList);

  // Offer the handoff only for a validated real-model response. Dataset bytes
  // remain in this browser; the destination rechecks owner and SHA-256.
  const fastaDatasets = state.datasets.filter((item) =>
    item && item.file_format === "fasta" && item.is_demo !== true
    && (!item.project_id || item.project_id === state.currentProjectId));
  const requestedDatasetId = typeof view?.dataset_id === "string" ? view.dataset_id : "";
  const selectedDataset = fastaDatasets.find((item) => item.id === requestedDatasetId)
    ?? chooseDefaultDataset(fastaDatasets);
  const handoff = createWorkbenchAiHandoff({
    projectId: state.currentProjectId,
    datasetId: selectedDataset?.id ?? null,
    dataset: selectedDataset ? {
      filename: selectedDataset.filename,
      sizeBytes: Number(selectedDataset.size_bytes),
      fileFormat: selectedDataset.file_format
    } : null,
    question,
    body
  });
  if (handoff) {
    const handoffSection = orchSection(output, "Continue in AI Research Workspace", "wb-orch-handoff");
    handoffSection.append(el("p", "wb-note",
      "Open the review workspace with this question and project prefilled. A saved FASTA is restored only from this browser after owner and SHA-256 checks. The imported model text remains advisory; AI Workspace builds its own allowlisted plan, and opening it does not submit, approve or execute anything."));
    const openButton = el("button", "wb-btn primary", "Open AI Workspace with this recommendation");
    openButton.id = "wb-orch-open-ai";
    openButton.type = "button";
    openButton.addEventListener("click", () => {
      try {
        window.sessionStorage.setItem(WORKBENCH_AI_HANDOFF_KEY, JSON.stringify(handoff));
        const params = new URLSearchParams();
        params.set("project", handoff.projectId);
        if (handoff.datasetId) params.set("dataset", handoff.datasetId);
        window.location.assign("ai.html?" + params.toString());
      } catch {
        setStatus("The recommendation could not be transferred in this tab. Nothing was submitted or executed.");
      }
    });
    handoffSection.append(openButton);
  }
}

function renderOrchestrationFollowUps(container, body) {
  if (!container) return;
  container.replaceChildren();
  const questions = D.orchestrationFollowUps(body, 6);
  for (const question of questions) {
    const button = el("button", "wb-btn small wb-orch-followup", question);
    button.type = "button";
    button.addEventListener("click", () => {
      $("wb-orch-question").value = question;
      runOrchestration().catch((error) => setStatus(`Orchestration failed: ${error.message}`));
    });
    container.append(button);
  }
}

// ------------------------------------------------------------------ wiring

function wireControls() {
  wireAccess();
  $("wb-new-project").addEventListener("click", () => {
    const form = $("wb-project-form");
    form.hidden = !form.hidden;
    if (!form.hidden) $("wb-project-name").focus();
  });
  $("wb-project-cancel").addEventListener("click", () => { $("wb-project-form").hidden = true; });
  $("wb-project-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const payload = {
      name: $("wb-project-name").value.trim(),
      description: $("wb-project-description").value,
      scientific_objective: $("wb-project-objective").value,
      status: $("wb-project-status").value
    };
    const checked = D.validateProjectCreate(payload);
    if (checked.error) { setStatus(checked.error); return; }
    try {
      let id;
      if (serverMode()) {
        const body = await api("/api/workspace/projects", { method: "POST", body: payload });
        id = D.resourceId(body?.project ?? {});
      } else {
        const created = D.createLocalProject(state.local, payload);
        if (created.error) throw new Error(created.error);
        state.local = created.state;
        safeSetItem(D.LOCAL_KEY, JSON.stringify(state.local));
        id = D.resourceId(created.project);
      }
      $("wb-project-form").reset();
      $("wb-project-form").hidden = true;
      // Refresh the owner-scoped roster without auto-opening a default
      // project first. The explicit open below must be the single navigation
      // that writes ?project=<id> for refresh/deep-link continuity.
      await loadProjects({ autoOpenDefault: false });
      setStatus("Project created. No analysis was executed.");
      if (id && id !== "unknown") await openProject(id);
    } catch (error) { setStatus(`Create failed: ${error.message}`); }
  });

  for (const button of document.querySelectorAll("[data-open-sample]")) {
    button.addEventListener("click", () => openSample().catch((error) => setStatus(`Sample failed: ${error.message}`)));
  }
  $("wb-open-sample").addEventListener("click", () => openSample().catch((error) => setStatus(`Sample failed: ${error.message}`)));

  $("wb-project-search").addEventListener("input", (event) => { state.query = event.target.value; renderHome(); });
  for (const chip of document.querySelectorAll("#wb-filterbar [data-filter], .wb-chips [data-filter]")) {
    chip.addEventListener("click", () => {
      state.filter = chip.dataset.filter;
      for (const other of document.querySelectorAll(".wb-chips [data-filter]")) {
        const active = other === chip;
        other.classList.toggle("active", active);
        other.setAttribute("aria-pressed", String(active));
      }
      renderHome();
    });
  }

  $("wb-back").addEventListener("click", () => showHome({ push: true }));
  $("wb-edit-toggle").addEventListener("click", () => { $("wb-edit-form").hidden = !$("wb-edit-form").hidden; });
  $("wb-edit-cancel").addEventListener("click", () => { $("wb-edit-form").hidden = true; });
  $("wb-edit-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.currentProjectId || state.isDemoProject) return;
    const patch = {
      name: $("wb-edit-name").value.trim(),
      description: $("wb-edit-description").value,
      scientific_objective: $("wb-edit-objective").value,
      status: $("wb-edit-status").value
    };
    const checked = D.validateProjectPatch(patch);
    if (checked.error) { setStatus(checked.error); return; }
    try {
      if (serverMode()) {
        await api(`/api/workspace/projects/${encodeURIComponent(state.currentProjectId)}`, { method: "PATCH", body: patch });
      } else {
        const updated = D.patchLocalProject(state.local, state.currentProjectId, patch);
        if (updated.error) throw new Error(updated.error);
        state.local = updated.state;
        safeSetItem(D.LOCAL_KEY, JSON.stringify(state.local));
      }
      await loadProjects();
      $("wb-edit-form").hidden = true;
      setStatus("Project metadata saved.");
    } catch (error) { setStatus(`Save failed: ${error.message}`); }
  });
  $("wb-archive").addEventListener("click", async () => {
    if (!state.currentProjectId || state.isDemoProject) return;
    try {
      if (serverMode()) {
        await api(`/api/workspace/projects/${encodeURIComponent(state.currentProjectId)}/archive`, { method: "POST" });
      } else {
        const updated = D.patchLocalProject(state.local, state.currentProjectId, { status: "archived" });
        if (updated.error) throw new Error(updated.error);
        state.local = updated.state;
        safeSetItem(D.LOCAL_KEY, JSON.stringify(state.local));
      }
      await loadProjects();
      setStatus("Project archived. Its metadata and history remain readable.");
    } catch (error) { setStatus(`Archive failed: ${error.message}`); }
  });

  for (const tab of document.querySelectorAll("#wb-tabs .wb-tab")) {
    tab.addEventListener("click", () => selectView(tab.dataset.view, { push: true }));
  }
  $("wb-tabs").addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tabs = [...document.querySelectorAll("#wb-tabs .wb-tab")]
      .filter((tab) => getComputedStyle(tab).display !== "none");
    const current = tabs.indexOf(document.activeElement);
    if (current < 0 || !tabs.length) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0
      : event.key === "End" ? tabs.length - 1
        : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next].focus();
    tabs[next].click();
  });
  $("wb-dataset-search").addEventListener("input", (event) => { state.datasetQuery = event.target.value; renderDatasets(); });
  wireDatasetFileMetadata();
  $("wb-dataset-form").addEventListener("submit", registerDataset);
  $("wb-microbiome-bundle-form").addEventListener("submit", registerMicrobiomeBundle);
  $("wb-recovery-load").addEventListener("click", () => loadRecovery().catch((error) => setStatus(`Recovery failed: ${error.message}`)));
  $("wb-plan-inspect").addEventListener("click", () => inspectPlan().catch((error) => setStatus(`Plan inspection failed: ${error.message}`)));
  $("wb-results-open").addEventListener("click", openResultFromInput);
  $("wb-assistant-ask").addEventListener("click", () => {
    const question = $("wb-assistant-input").value.trim();
    if (!question) { setStatus("Enter a question first."); return; }
    askQuestion(question).catch((error) => setStatus(`Question failed: ${error.message}`));
  });
  $("wb-orch-run").addEventListener("click", () => runOrchestration().catch((error) => setStatus(`Orchestration failed: ${error.message}`)));
  $("wb-orch-auto")?.addEventListener("click", () => runOrchestration({ automatic: true }).catch((error) => setStatus(`Auto-plan failed: ${error.message}`)));
  $("wb-orch-flagship")?.addEventListener("click", () => {
    $("wb-orch-question").value = FLAGSHIP_QUESTION;
    runOrchestration().catch((error) => setStatus(`Orchestration failed: ${error.message}`));
  });

  desktopAssistant.addEventListener?.("change", placeAssistant);
  window.addEventListener("popstate", () => {
    const link = D.parseWorkbenchUrl(window.location.search);
    if (link.projectId) openProject(link.projectId, { push: false, view: link.view }).catch((error) => setStatus(`Navigation failed: ${error.message}`));
    else showHome({ push: false });
  });
}

async function startup() {
  state.local = D.normalizeLocalState(safeGetItem(D.LOCAL_KEY));
  const link = D.parseWorkbenchUrl(window.location.search);
  state.currentProjectId = link.projectId;
  state.explicitProjectLink = link.hadProjectParam;
  state.view = link.view;
  wireControls();
  updateModeUi();
  placeAssistant();
  renderJourney(null);
  if (isFileMode()) {
    await loadProjects();
    setStatus("Local file mode: no server session lookup is possible; using the local browser session.");
    if (link.hadProjectParam && !link.projectId) setStatus("The project reference in the URL was invalid; no project was opened.");
    return;
  }
  let observed;
  try { observed = await getSession(); } catch (error) { observed = { state: "error", message: error.message }; }
  if (observed.state === "signed-in") {
    await applySession(observed, `Restored server-verified session for ${observed.session.email || observed.session.userId}.`);
    // Explicit, neutral feedback for an unusable deep link; never reveal
    // whether a foreign/invalid project exists.
    if (link.hadProjectParam && !state.currentProjectId) {
      setStatus(link.projectId
        ? "The project referenced in the URL was not found or is not available to you. No project was opened."
        : "The project reference in the URL was invalid; no project was opened.");
    }
    return;
  }
  await loadProjects();
  if (observed.state === "unconfigured") {
    state.authUnconfigured = true;
    updateModeUi();
    setStatus(`${AUTH_UNCONFIGURED_MESSAGE}. Keeping the local browser session.`);
  } else if (observed.state === "error") {
    setStatus(`Session check failed (${observed.message ?? "unknown error"}); keeping the local browser session.`);
  } else {
    setStatus("No server session: using the local browser session. Researcher access is available above.");
  }
  if (link.hadProjectParam && !link.projectId) setStatus("The project reference in the URL was invalid; no project was opened.");
}

startup().catch((error) => setStatus(`Startup failed: ${error.message}`));
