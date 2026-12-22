/* M7.18 research assistant controller.
 *
 * Honesty contract: every project fact comes from /api/assistant/context,
 * every result fact from /api/assistant/interpret (which reads the genuine
 * stored result), and every plan is an unsubmitted proposal. No model text is
 * produced here; the AI chat composer is disabled unless /api/assistant/status
 * reports a genuinely available provider. Conversations live in localStorage
 * only, under a bucket derived from the server-supplied opaque account_scope,
 * and are labelled as browser-local everywhere they are shown. No client value
 * (email, user id, token or URL parameter) is ever used to choose that bucket.
 */

const STORAGE_PREFIX = "m718.researchAssistant.conversations.v2.scope_";
const MESSAGE_KINDS = new Set(["user", "brief", "plan", "interpret", "error", "chat"]);
const CONVERSATION_ID = /^conv_[A-Za-z0-9_-]{1,80}$/;
// Stored microbiome jobs and owner-scoped phylogenetics workspace runs.
const RUN_ID = /^(job|run)_[0-9a-f]{16}$/;
// Opaque, server-derived hash. The regex only guards against key injection;
// it never constructs or infers an identity from client data.
const ACCOUNT_SCOPE = /^[A-Za-z0-9_-]{6,128}$/;
const PROJECT_STORAGE_PREFIX = "m718.researchAssistant.selectedProject.v1.scope_";
const PROJECT_ID_PATTERN = /^proj_[0-9a-f]{16}$/;

import { PROVIDER_STATUS, classifyProviderStatus, providerHelpText } from "./provider-status.js?v=ra-tools-20261221-1";
import { buildAutomaticPlanQuestion, chooseDefaultDataset, chooseDefaultProject } from "./autopilot-context.js?v=ra-autopilot-20261210-1";
import { parseAssistantSsePayload } from "./assistant-sse.js?v=assistant-agent-20261223-1";
import { renderAssistantMarkdown } from "./assistant-markdown.js?v=assistant-md-20261221-1";
import { prepareAssistantAttachments } from "./assistant-attachments.js?v=assistant-attachments-20261221-3";
import { renderAssistantVisualization } from "./assistant-visualizations.js?v=ra-visuals-20261204-1";
import { queryLengthsFromFasta } from "./blast.js";
import {
  submitPhyloChatWorkflow,
  compactPhyloChatResult,
  advancePhyloChatWorkflow
} from "./assistant-phylo-workflow.js?v=assistant-chat-phylo-run-20261221-1";
import {
  EXAMPLE_DATASET, MICROBIOME_STEPS, microbiomePayload, microbiomeSummaryText, missingMicrobiomeFiles,
  readMicrobiomeFiles, runProteinAnnotation, startMicrobiomeRun, stepMicrobiomeRun
} from "./assistant-run-agent.js?v=assistant-run-agent-20261222-1";
import {
  AGENT_PLAN_TOOL_ID, STEP_STATUS_WORDS, initialAgentRun, approveAgentRun, advanceAgentRun,
  nextAgentDue, agentProgress, agentSummaryText, MAX_STEP_SUMMARY
} from "./assistant-agent.js?v=assistant-agent-20261223-1";

const byId = (id) => document.getElementById(id);
const dom = {
  badge: byId("ra-backend-badge"),
  banner: byId("ra-provider-banner"),
  bannerTitle: byId("ra-provider-title"),
  bannerDetail: byId("ra-provider-detail"),
  name: byId("ra-active-name"),
  description: byId("ra-active-description"),
  meta: byId("ra-active-meta"),
  picker: byId("ra-project-picker"),
  reloadProjects: byId("ra-reload-projects"),
  error: byId("ra-error"),
  shell: document.querySelector(".ra-shell"),
  sidebarToggle: byId("ra-sidebar-toggle"),
  sidebar: byId("ra-sidebar"),
  newConversation: byId("ra-new-conversation"),
  search: byId("ra-conversation-search"),
  list: byId("ra-conversation-list"),
  empty: byId("ra-conversation-empty"),
  current: byId("ra-current-conversation"),
  clear: byId("ra-clear-conversations"),
  status: byId("ra-assistant-state"),
  runBadge: byId("ra-run-badge"),
  identityNote: byId("ra-identity-note"),
  ask: byId("ask"),
  referenced: byId("ra-referenced-result"),
  referencedId: byId("ra-referenced-id"),
  referencedNote: byId("ra-referenced-note"),
  referencedExplain: byId("ra-referenced-explain"),
  referencedAsk: byId("ra-referenced-ask"),
  messages: byId("ra-message-list"),
  timelineNote: byId("ra-timeline-note"),
  suggested: byId("ra-suggested-list"),
  planQuestion: byId("ra-plan-question"),
  planDataset: byId("ra-plan-dataset"),
  runId: byId("ra-run-id"),
  draftPlan: byId("ra-draft-plan"),
  explainResult: byId("ra-explain-result"),
  reloadContext: byId("ra-reload-context"),
  composer: byId("ra-composer"),
  modelInput: byId("ra-model-input"),
  chatState: byId("ra-chat-state"),
  sendModel: byId("ra-send-model"),
  stopModel: byId("ra-stop-model"),
  composerHelp: byId("ra-composer-help"),
  // M7.21 orchestration panel. It never appends to localStorage conversations.
  orch: byId("ra-orch"),
  orchForm: byId("ra-orch-form"),
  orchQuestion: byId("ra-orch-question"),
  orchRun: byId("ra-orch-run"),
  orchBanner: byId("ra-orch-banner"),
  orchBannerTitle: byId("ra-orch-banner-title"),
  orchBannerDetail: byId("ra-orch-banner-detail"),
  orchChip: byId("ra-orch-provider-chip"),
  orchOutput: byId("ra-orch-output"),
  orchGenerated: byId("ra-orch-generated"),
  orchApp: byId("ra-orch-app"),
  toolLibrary: byId("ra-tool-library"),
  sequenceFile: byId("ra-sequence-file"),
  attachmentList: byId("ra-attachment-list")
};

const state = {
  conversations: [],
  activeId: null,
  projects: [],
  projectId: null,
  context: null,
  runId: null,
  // Provider availability (server-reported model chat readiness) is DISTINCT
  // from user authorization (a verified human session). Neither is inferred
  // from the other, and neither is carried over from a previous request.
  providerAvailable: false,
  providerStatus: PROVIDER_STATUS.LOADING,
  providerStatusView: null,
  providerLoading: true,
  providerNotice: "",
  providerReason: "",
  userAuthorized: false,
  busy: false,
  renamingId: null,
  deleteConfirmId: null,
  clearConfirm: false,
  search: "",
  // null means no verified human account scope (signed out / operator-only /
  // auth unconfigured). No previous researcher's conversations may be shown.
  accountScope: null,
  storageScope: null,
  identityMode: "unknown",
  // Bumped whenever the account scope changes; in-flight results from the
  // previous scope are discarded instead of being rendered.
  scopeGeneration: 0,
  referencedRunId: null,
  orchestrationAvailable: false,
  // Abort controller for the active streaming chat request (Stop button).
  abortController: null,
  pendingFiles: [],
  preparingAttachments: false,
  // Microbiome files stay in memory only, per conversation, until Run is
  // pressed. They are never written to browser storage.
  microbiomeInputs: new Map(),
  startingRuns: new WeakSet()
};

// Fixed, code-owned labels. A payload stored in localStorage never gets to
// choose its own label; a "chat" entry without the code-owned marker is not
// presented as genuine model output.
const MESSAGE_LABELS = Object.freeze({
  user: "Researcher",
  brief: "Question brief · deterministic",
  plan: "Plan proposal · deterministic",
  interpret: "Stored result interpretation · deterministic",
  error: "Error",
  chat: "Assistant"
});


// A small line icon for an icon-only button; the button keeps an aria-label.
const ICON_PATHS = {
  pencil: "M4.75 19.25h3.5L18.6 8.9a2.47 2.47 0 0 0-3.5-3.5L4.75 15.75v3.5ZM13.75 6.75l3.5 3.5",
  trash: "M5 7.25h14M9.75 7.25V5.5c0-.55.45-1 1-1h2.5c.55 0 1 .45 1 1v1.75M7 7.25l.7 11.1c.05.8.71 1.4 1.5 1.4h5.6c.79 0 1.45-.6 1.5-1.4l.7-11.1M10.25 10.75v5.5M13.75 10.75v5.5",
  check: "m5.5 12.5 4 4 9-9",
  close: "m7 7 10 10M17 7 7 17"
};
function iconSvg(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "ra-row-icon");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICON_PATHS[name]);
  svg.append(path);
  return svg;
}
function iconButton(name, label, className = "") {
  const button = el("button", `ra-icon-button${className ? ` ${className}` : ""}`);
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.append(iconSvg(name));
  return button;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function option(value, label) {
  const node = el("option", "", label);
  node.value = value;
  return node;
}

function showError(message) {
  dom.error.textContent = String(message ?? "An error occurred.");
  dom.error.hidden = false;
}

function clearError() {
  dom.error.textContent = "";
  dom.error.hidden = true;
}

class AssistantApiError extends Error {
  constructor(message, status, code, retryAfterSeconds = 0) {
    super(message);
    this.name = "AssistantApiError";
    this.status = status;
    this.code = typeof code === "string" ? code : "";
    this.retryAfterSeconds = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.min(3600, Math.ceil(retryAfterSeconds)) : 0;
    // Denied bodies contain error/code only. The full body is deliberately
    // not retained here so no scientific field can leak into the UI.
  }
}

async function api(path, { method = "GET", body } = {}) {
  const options = { method, credentials: "same-origin", headers: { Accept: "application/json" } };
  if (body !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  let payload = null;
  try { payload = await response.json(); } catch { /* no JSON body */ }
  if (!response.ok) {
    const message = typeof payload?.error === "string" && payload.error
      ? payload.error : `Request failed (${response.status}).`;
    const retryAfter = Number(response.headers.get("Retry-After")) || Number(payload?.retry_after_seconds) || 0;
    throw new AssistantApiError(message, response.status, payload?.code, retryAfter);
  }
  return payload;
}

// ------------------------------------------------- browser-local conversations

function normalizeConversation(value) {
  if (!value || typeof value !== "object" || typeof value.id !== "string") return null;
  if (!Array.isArray(value.messages)) return null;
  const messages = value.messages
    .filter((item) => item && MESSAGE_KINDS.has(item.kind) && item.payload && typeof item.payload === "object")
    // Deterministic entries never carry the code-owned provider marker. A
    // stored entry claiming to be chat without it is kept but relabelled as
    // unverified by labelFor() — it is not shown as real model output.
    .slice(0, 200)
    .map((item) => ({
      kind: item.kind,
      payload: item.payload,
      at: typeof item.at === "string" ? item.at : ""
    }));
  return {
    id: value.id.slice(0, 100),
    title: typeof value.title === "string" ? value.title.slice(0, 120) : "Untitled conversation",
    created_at: typeof value.created_at === "string" ? value.created_at : "",
    updated_at: typeof value.updated_at === "string" ? value.updated_at : "",
    messages
  };
}

function storageKeyFor(scope) {
  return typeof scope === "string" && (scope === "public" || ACCOUNT_SCOPE.test(scope)) ? `${STORAGE_PREFIX}${scope}` : null;
}

function storageKey() {
  return storageKeyFor(state.storageScope);
}

function preferredProjectStorageKey() {
  return state.accountScope && ACCOUNT_SCOPE.test(state.accountScope)
    ? `${PROJECT_STORAGE_PREFIX}${state.accountScope}`
    : null;
}

function readPreferredProjectId() {
  const key = preferredProjectStorageKey();
  if (!key) return null;
  try {
    const value = localStorage.getItem(key);
    return typeof value === "string" && PROJECT_ID_PATTERN.test(value) ? value : null;
  } catch {
    return null;
  }
}

function writePreferredProjectId(projectId) {
  const key = preferredProjectStorageKey();
  if (!key) return;
  try {
    if (typeof projectId === "string" && PROJECT_ID_PATTERN.test(projectId)) {
      localStorage.setItem(key, projectId);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Selection remains functional in memory when browser storage is unavailable.
  }
}

function loadConversations() {
  const key = storageKey();
  if (!key) return []; // never read an unscoped or previous account's bucket
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeConversation).filter(Boolean);
  } catch {
    return [];
  }
}

function persistConversations() {
  const key = storageKey();
  if (!key) return; // no public or verified account scope: nothing is written
  try {
    localStorage.setItem(key, JSON.stringify(state.conversations));
  } catch {
    showError("Browser storage is unavailable or full. This conversation will not survive a reload.");
  }
}


function activeConversation() {
  return state.conversations.find((item) => item.id === state.activeId) ?? null;
}

function makeConversationId() {
  const suffix = globalThis.crypto?.randomUUID
    ? crypto.randomUUID().replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)
    : String(Date.now());
  return `conv_${Date.now().toString(36)}_${suffix}`;
}

function newConversation(id) {
  const useId = CONVERSATION_ID.test(String(id ?? "")) ? String(id) : makeConversationId();
  if (state.conversations.some((item) => item.id === useId)) {
    activateConversation(useId);
    return;
  }
  const now = new Date().toISOString();
  state.conversations.unshift({
    id: useId, title: "Untitled conversation", created_at: now, updated_at: now, messages: []
  });
  state.activeId = useId;
  persistConversations();
  renderConversations();
  renderTimeline();
  clearError();
}

function activateConversation(id) {
  state.activeId = id;
  state.renamingId = null;
  state.deleteConfirmId = null;
  renderConversations();
  renderTimeline();
  clearError();
}

function appendEntry(kind, payload) {
  if (!MESSAGE_KINDS.has(kind)) return;
  if (!activeConversation()) newConversation();
  const conversation = activeConversation();
  // A title chosen by the researcher is never overwritten by later activity.
  if (kind === "user" && conversation.messages.length === 0
      && conversation.title === "Untitled conversation" && typeof payload.text === "string") {
    conversation.title = payload.text.slice(0, 72) || "Untitled conversation";
  }
  conversation.messages.push({ kind, payload, at: new Date().toISOString() });
  conversation.updated_at = new Date().toISOString();
  persistConversations();
  renderConversations();
  renderTimeline();
}

function lastUserQuestion() {
  const conversation = activeConversation();
  if (!conversation) return "";
  for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
    const message = conversation.messages[index];
    if (message.kind === "user" && typeof message.payload.text === "string") return message.payload.text;
  }
  return "";
}

function renderConversations() {
  const search = state.search.trim().toLowerCase();
  const visible = state.conversations.filter((item) => {
    if (!search) return true;
    const text = `${item.title} ${item.messages.map((message) => JSON.stringify(message.payload)).join(" ")}`.toLowerCase();
    return text.includes(search);
  });
  dom.list.replaceChildren();
  for (const conversation of visible) {
    const li = el("li", `ra-conversation-item${conversation.id === state.activeId ? " active" : ""}`);
    if (state.renamingId === conversation.id) {
      const row = el("div", "ra-rename-row");
      const input = el("input");
      input.type = "text";
      input.maxLength = 120;
      input.value = conversation.title;
      input.setAttribute("aria-label", "Conversation title");
      const save = iconButton("check", "Save", "ra-row-save");
      save.addEventListener("click", () => {
        const title = input.value.trim().slice(0, 120);
        if (title) conversation.title = title;
        state.renamingId = null;
        conversation.updated_at = new Date().toISOString();
        persistConversations();
        renderConversations();
      });
      const cancel = iconButton("close", "Cancel");
      cancel.addEventListener("click", () => { state.renamingId = null; renderConversations(); });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") { event.preventDefault(); save.click(); }
        if (event.key === "Escape") { event.preventDefault(); cancel.click(); }
      });
      row.append(input, save, cancel);
      li.append(row);
      dom.list.append(li);
      input.focus();
      continue;
    }

    const select = el("button", "ra-conversation-select");
    select.type = "button";
    const meta = `${conversation.messages.length} message(s) · browser-local`;
    select.title = `${conversation.title} · ${meta}`;
    select.append(el("span", "ra-conversation-title", conversation.title));
    select.append(el("span", "ra-conversation-meta", meta));
    select.addEventListener("click", () => activateConversation(conversation.id));

    const tools = el("div", "ra-conversation-tools");
    const rename = iconButton("pencil", `Rename conversation ${conversation.title}`);
    rename.addEventListener("click", () => { state.renamingId = conversation.id; renderConversations(); });
    const confirming = state.deleteConfirmId === conversation.id;
    const remove = iconButton("trash",
      confirming ? `Confirm delete conversation ${conversation.title}` : `Delete conversation ${conversation.title}`,
      confirming ? "confirm-delete" : "");
    if (confirming) {
      remove.title = "Click again to delete";
      remove.append(el("span", "ra-confirm-label", "Delete?"));
      li.classList.add("confirming");
    }
    remove.addEventListener("click", () => {
      if (state.deleteConfirmId !== conversation.id) {
        state.deleteConfirmId = conversation.id;
        renderConversations();
        return;
      }
      state.conversations = state.conversations.filter((item) => item.id !== conversation.id);
      if (state.activeId === conversation.id) state.activeId = state.conversations[0]?.id ?? null;
      state.deleteConfirmId = null;
      persistConversations();
      renderConversations();
      renderTimeline();
    });
    tools.append(rename, remove);
    li.append(select, tools);
    dom.list.append(li);
  }
  // Rows may be rebuilt mid-request (e.g. by appendEntry); keep their
  // rename/delete/select controls gated while any request is in flight.
  for (const control of dom.list.querySelectorAll("button, input")) control.disabled = state.busy;
  dom.empty.hidden = visible.length > 0;
  const active = activeConversation();
  dom.current.textContent = active
    ? `Current conversation: ${active.title} (browser-local only)`
    : "Current conversation: none";
}

// ------------------------------------------------------------------- timeline

function itemsBlock(parent, title, items, render = (value) => value) {
  if (!Array.isArray(items) || items.length === 0) return;
  parent.append(el("h4", "ra-section-title", title));
  const list = el("ul", "ra-items");
  for (const item of items.slice(0, 12)) list.append(el("li", "", String(render(item))));
  parent.append(list);
}

function fieldBlock(parent, title, fields) {
  if (!Array.isArray(fields) || fields.length === 0) return;
  parent.append(el("h4", "ra-section-title", title));
  const list = el("ul", "ra-kv");
  for (const entry of fields.slice(0, 12)) {
    const li = el("li");
    li.append(el("span", "field", `${entry.field}: `));
    li.append(document.createTextNode(String(entry.value)));
    list.append(li);
  }
  parent.append(list);
}

function chip(text, tone = "") {
  return el("span", `ra-chip${tone ? ` ${tone}` : ""}`, text);
}

function card(title, chipNode) {
  const root = el("div", "ra-tool-card");
  const head = el("div", "ra-tool-head");
  head.append(el("strong", "", title));
  if (chipNode) head.append(chipNode);
  const body = el("div", "ra-tool-body");
  root.append(head, body);
  return { root, body };
}

// Every access label comes from the server response (or the HTTP status of a
// failed request) captured when the request was made. Nothing here assumes a
// run is public, owned, attached to a project, or even present.
function classifyInterpret({ ok = true, httpStatus = 200, code = "", payload = null } = {}) {
  const denied = (label) => ({ label, tone: "no", showBadge: false });
  if (!ok) {
    if (httpStatus === 401) return denied("Access denied · sign in required");
    if (httpStatus === 403) return denied("Access denied");
    if (httpStatus === 404) return denied("Result not found");
    if (httpStatus === 503) return denied("Result unavailable");
    if (httpStatus === 400) return denied("Invalid result reference");
    return denied("Result unavailable");
  }
  if (payload?.status === "not_available") return denied("Result unavailable / not available");
  // No "Not attached to a project" label is derived here: the server does not
  // emit a project-attachment field, and a client-stored one is not evidence.
  if (payload?.access === "private_owner") {
    return { label: "Private result · accessible to signed-in owner", tone: "", showBadge: true };
  }
  if (payload?.access === "public_demo") {
    return { label: "Explicit public demonstration result", tone: "", showBadge: true };
  }
  const hasContent = payload && (Array.isArray(payload.evidence) || Array.isArray(payload.observations)
    || Array.isArray(payload.statistical_findings) || Array.isArray(payload.interpretations)
    || typeof payload.answer_scope === "string");
  return hasContent ? denied("Result unavailable / not available") : denied("Missing result");
}

function applyRunBadge(classification) {
  dom.runBadge.classList.remove("denied");
  if (!classification?.showBadge) {
    dom.runBadge.hidden = true;
    dom.runBadge.textContent = "";
    return;
  }
  dom.runBadge.textContent = classification.label;
  dom.runBadge.hidden = false;
  dom.runBadge.classList.toggle("denied", classification.tone === "no");
}

function labelFor(message) {
  if (message.kind === "chat" && message.payload?.provider_response !== true) {
    return "Stored entry · label not verified";
  }
  return MESSAGE_LABELS[message.kind] ?? "Message";
}

function renderBrief(payload) {
  const { root, body } = card("Question brief", chip("deterministic · no model"));
  body.append(el("p", "ra-message-body", `Question kind: ${payload.question_kind ?? "general_method"}`));
  itemsBlock(body, "Research intent — what you want to investigate (not a dataset fact)", payload.wants);
  fieldBlock(body, "Evidence from your owner-scoped project", [
    ...(payload.evidence?.from_project ?? []), ...(payload.evidence?.from_dataset ?? [])
  ]);
  itemsBlock(body, "Missing information", payload.missing_information);
  itemsBlock(body, "Clarifying questions", payload.clarifying_questions);
  body.append(el("p", "ra-card-note", payload.epistemic_note ?? ""));
  if (typeof payload.question === "string") {
    const row = el("div", "ra-card-action");
    const button = el("button", "secondary-button small-button", "Draft an analysis plan from this question");
    button.type = "button";
    button.addEventListener("click", () => { dom.planQuestion.value = payload.question; draftPlan(); });
    row.append(button);
    body.append(row);
  }
  return root;
}

function renderPlan(payload) {
  const execution = payload.execution ?? {};
  const { root, body } = card("Analysis plan proposal", chip("not submitted · approval required", "no"));
  body.append(el("p", "ra-message-body", payload.objective ?? ""));
  body.append(el("p", "ra-card-note", execution.note ?? ""));
  const facts = el("ul", "ra-kv");
  for (const [label, value] of [
    ["submitted", execution.submitted],
    ["requires_approval", execution.requires_approval],
    ["consent_required", execution.consent_required],
    ["approval_through", execution.approval_through]
  ]) {
    const li = el("li");
    li.append(el("span", "field", `${label}: `));
    li.append(document.createTextNode(String(value)));
    facts.append(li);
  }
  body.append(facts);

  const planStatus = payload.status ?? payload.plan_status;
  if (typeof planStatus === "string" && /blocked|incomplete/i.test(planStatus)) {
    body.append(chip(`plan status: ${planStatus}`, "no"));
    body.append(el("p", "ra-card-note",
      `Plan status: ${planStatus}. No analysis was submitted and no findings exist from this plan.`));
  }

  const steps = Array.isArray(payload.steps) ? payload.steps : [];
  if (steps.length) {
    body.append(el("h4", "ra-section-title", "Proposed steps (catalog tools only)"));
    for (const step of steps) {
      const box = el("div", "ra-step");
      const head = el("div", "ra-step-head");
      head.append(el("code", "", step.tool_id));
      head.append(chip(`availability: ${step.availability}`, step.available ? "yes" : "no"));
      head.append(chip(`external egress: ${step.external_egress ? "yes" : "no"}`, step.external_egress ? "no" : ""));
      head.append(chip(`consent: ${step.consent_required ? "required" : "not required"}`, step.consent_required ? "no" : ""));
      box.append(head);
      box.append(el("p", "ra-card-note", step.why ?? ""));
      box.append(el("p", "ra-mono", `inputs: ${(step.inputs ?? []).join(", ") || "not bound"}`));
      box.append(el("p", "ra-mono", `params: ${JSON.stringify(step.params ?? {})}`));
      box.append(el("p", "ra-card-note", `expected outputs: ${(step.expected_outputs ?? []).join(", ") || "not declared"}`));
      if (Array.isArray(step.dependencies) && step.dependencies.length) {
        box.append(el("p", "ra-card-note", `dependencies: ${step.dependencies.join("; ")}`));
      }
      body.append(box);
    }
  } else {
    body.append(el("p", "ra-card-note", "No executable step was proposed. Clarify the question or register a suitable tool."));
  }

  itemsBlock(body, "Method alternatives (with real differences)", payload.method_alternatives,
    (item) => `${item.method} — ${item.difference} Use when: ${item.when_to_use}`);
  itemsBlock(body, "Required inputs", payload.required_inputs);
  itemsBlock(body, "Preconditions", payload.preconditions);
  itemsBlock(body, "Scientific assumptions", payload.scientific_assumptions);
  itemsBlock(body, "Clarifying questions", payload.clarifying_questions);
  itemsBlock(body, "Limitations", payload.limitations);
  if (payload.evidence_basis) {
    body.append(el("p", "ra-mono", `evidence basis: ${JSON.stringify(payload.evidence_basis)}`));
  }
  return root;
}

function statisticalFindingsBlock(parent, findings) {
  parent.append(el("h4", "ra-section-title", "Statistical findings"));
  if (!Array.isArray(findings) || findings.length === 0) {
    parent.append(el("p", "ra-card-note",
      "None computed. No p-value or test result was reported; no test was run by this interpretation."));
    return;
  }
  const list = el("ul", "ra-items");
  for (const item of findings.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const li = el("li");
    // Verbatim server label and value; no generic relabelling (p/q/adjusted).
    li.append(el("span", "field", `${item.label ?? "unlabelled"}: `));
    li.append(document.createTextNode(String(item.value ?? "")));
    list.append(li);
  }
  parent.append(list);
}

function renderInterpret(payload) {
  const classification = payload.access_classification
    ?? classifyInterpret({ ok: true, httpStatus: 200, payload });
  const { root, body } = card("Stored result interpretation",
    chip(classification.label, classification.tone));
  body.append(el("p", "ra-message-body", payload.answer_scope ?? ""));
  if (classification.tone === "no") {
    // Denied, unavailable, missing or unattached results expose no scientific
    // fields at all — only the honest status and any "not available" reasons.
    itemsBlock(body, "Not available", payload.unavailable,
      (item) => `${item.field}: ${item.value} — ${item.reason}`);
    body.append(el("p", "ra-card-note", "No scientific fields are shown for this result classification."));
    return root;
  }
  itemsBlock(body, "Observations", payload.observations);
  statisticalFindingsBlock(body, payload.statistical_findings);
  itemsBlock(body, "Interpretations", payload.interpretations);
  itemsBlock(body, "Hypotheses", payload.hypotheses, (item) => String(item));
  if (!Array.isArray(payload.hypotheses) || payload.hypotheses.length === 0) {
    body.append(el("p", "ra-card-note", "No hypotheses were generated from incomplete evidence."));
  }
  itemsBlock(body, "Not available", payload.unavailable,
    (item) => `${item.field}: ${item.value} — ${item.reason}`);
  fieldBlock(body, "Evidence actually present in the stored result", payload.evidence);
  itemsBlock(body, "Limitations", payload.limitations);
  if (RUN_ID.test(String(payload.run_id ?? ""))) {
    const row = el("p", "ra-studio-link");
    row.append(document.createTextNode("Result navigation: "));
    const link = el("a", "", payload.result_kind === "phylogenetics"
      ? "Open Research Workspace" : "Open result in Results Studio");
    link.href = payload.result_kind === "phylogenetics"
      ? "workspace.html" : `microbiome-studio.html?run_id=${encodeURIComponent(payload.run_id)}`;
    row.append(link);
    body.append(row);
  }
  return root;
}


const TOOL_MODE_LABELS = Object.freeze({
  worker_chat: "Runs in chat",
  approval_handoff: "Workflow approval",
  tool_page: "Open tool page",
  partial: "Partial / not verified",
  unavailable: "Unavailable"
});

async function loadToolLibrary() {
  if (!dom.toolLibrary) return;
  dom.toolLibrary.replaceChildren(el("p", "ra-tool-library-state", "Loading current site catalogue…"));
  try {
    const response = await fetch("/api/tools/catalog", {
      method: "GET", credentials: "same-origin", headers: { Accept: "application/json" }
    });
    if (!response.ok) throw new Error("Catalogue request failed (" + response.status + ").");
    const payload = await response.json();
    const tools = Array.isArray(payload?.tools) ? payload.tools : [];
    if (!tools.length) throw new Error("The site returned no registered capabilities.");
    const grid = el("div", "ra-tool-library-grid");
    for (const tool of tools) {
      if (!tool || typeof tool.id !== "string") continue;
      const mode = Object.hasOwn(TOOL_MODE_LABELS, tool.chat_execution) ? tool.chat_execution : "unavailable";
      const card = el("article", "ra-tool-library-card");
      const head = el("div", "ra-tool-library-card-head");
      head.append(el("code", "ra-tool-library-id", tool.id));
      const badge = el("span", "ra-tool-library-mode", TOOL_MODE_LABELS[mode]);
      badge.dataset.mode = mode;
      head.append(badge);
      card.append(head);
      card.append(el("p", "ra-tool-library-purpose",
        typeof tool.scientific_purpose === "string" ? tool.scientific_purpose : "Registered site capability."));
      const meta = [];
      if (tool.kind === "workflow") meta.push("workflow");
      if (tool.availability) meta.push("availability: " + tool.availability);
      if (typeof tool.production_ready === "boolean") meta.push(tool.production_ready ? "production-ready" : "not production-ready");
      if (meta.length) card.append(el("p", "ra-tool-library-meta", meta.join(" · ")));
      const href = tool.entry_point?.href;
      if (typeof href === "string" && /^[a-z0-9][a-z0-9./#_-]{0,159}$/i.test(href)) {
        const link = el("a", "ra-tool-library-link",
          typeof tool.entry_point.label === "string" ? tool.entry_point.label : "Open tool page");
        link.href = href;
        card.append(link);
      }
      grid.append(card);
    }
    dom.toolLibrary.replaceChildren(grid);
  } catch (error) {
    dom.toolLibrary.replaceChildren(el("p", "ra-tool-library-state",
      "The live tool catalogue could not be loaded. " + String(error?.message ?? "Refresh the page to retry.")));
  }
}

function renderMessageAttachments(parent, attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return;
  const row = el("div", "ra-message-attachments");
  for (const item of attachments.slice(0, 8)) {
    if (!item || typeof item.name !== "string") continue;
    const name = el("span", "ra-message-attachment");
    const status = item.status === "text_extracted" ? "Text extracted"
      : item.status === "local_private_data" ? "Kept local"
      : item.status === "fasta_private_input" ? "Worker-private FASTA"
      : item.status === "fasta_too_large_local" ? "Large FASTA · local only"
      : item.status === "sent_as_image" ? "Image attached"
      : item.status === "pdf_no_text" ? "Kept local · PDF text unavailable"
      : item.status === "private_profiled_local" ? "Profiled locally · raw data withheld"
      : item.status === "too_large" ? "Too large"
      : item.status === "text_limit" ? "Skipped · text limit" : "Local only";
    name.append(el("span", "", item.name + " · " + status));
    row.append(name);
  }
  if (row.childElementCount) parent.append(row);
}

function safeAssistantPageHref(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9./#_-]{0,159}$/i.test(value)
    && !value.includes("..") && !value.includes(":") ? value : "";
}

function downloadAssistantArtifact(item, parent = null) {
  if (!item || typeof item.content !== "string" || !item.content || item.content.length > 3 * 1024 * 1024) return null;
  const allowed = new Set([
    "text/csv", "text/tab-separated-values", "text/plain", "text/markdown", "text/xml",
    "application/json", "application/pdf", "application/zip", "application/octet-stream",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "image/png", "image/jpeg", "image/webp", "image/gif"
  ]);
  const mime = allowed.has(item.mime_type) ? item.mime_type : "text/plain";
  let blob;
  if (item.encoding === "base64") {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.content)
        || item.content.length > 4 * 1024 * 1024) return null;
    try {
      const binary = atob(item.content);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      blob = new Blob([bytes], { type: mime });
    } catch { return null; }
  } else {
    if (item.encoding && item.encoding !== "utf8") return null;
    blob = new Blob([item.content], { type: mime + ";charset=utf-8" });
  }
  const filename = String(item.filename ?? "result.txt").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 100) || "result.txt";
  const url = URL.createObjectURL(blob);
  if (parent && mime.startsWith("image/")) {
    const preview = el("img", "ra-artifact-preview");
    preview.src = url;
    preview.alt = item.name || filename;
    preview.loading = "lazy";
    parent.append(preview);
  }
  const anchor = el("a", "ra-tool-action-link", "Download " + (item.name || filename));
  anchor.href = url;
  anchor.download = filename;
  anchor.addEventListener("click", () => window.setTimeout(() => URL.revokeObjectURL(url), 60000), { once: true });
  return anchor;
}

function formatFileSize(size) {
  if (!Number.isFinite(size) || size < 0) return "Unknown size";
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}

function renderQueuedFiles() {
  if (!dom.attachmentList) return;
  dom.attachmentList.replaceChildren();
  for (const entry of state.pendingFiles) {
    const row = el("div", "ra-attachment-item");
    if (entry.previewUrl) {
      const preview = el("img");
      preview.src = entry.previewUrl;
      preview.alt = "Preview of " + entry.file.name;
      row.append(preview);
    }
    const metadata = el("span", "ra-attachment-meta");
    metadata.append(el("span", "ra-attachment-name", entry.file.name));
    metadata.append(el("span", "ra-attachment-detail", formatFileSize(entry.file.size)));
    const remove = el("button", "ra-attachment-remove", "Remove");
    remove.type = "button";
    remove.setAttribute("aria-label", "Remove " + entry.file.name);
    remove.disabled = state.busy || state.preparingAttachments;
    remove.addEventListener("click", () => {
      state.pendingFiles = state.pendingFiles.filter((item) => item !== entry);
      if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
      renderQueuedFiles();
      recomputeSendModel();
    });
    row.append(metadata, remove);
    dom.attachmentList.append(row);
  }
  dom.attachmentList.hidden = state.pendingFiles.length === 0;
}

function queueAssistantFiles(files) {
  const selected = [...(files ?? [])];
  if (state.busy || state.preparingAttachments) {
    showError("Wait for the current message to finish before attaching more files.");
    return;
  }
  const remaining = 8 - state.pendingFiles.length;
  if (selected.length > remaining) {
    showError("Attach up to eight files per message.");
    return;
  }
  for (const file of selected) {
    if (!file || typeof file.name !== "string") continue;
    const image = ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(String(file.type || "").toLowerCase());
    state.pendingFiles.push({ file, previewUrl: image && file.size <= 2.5 * 1024 * 1024 ? URL.createObjectURL(file) : "" });
  }
  clearError();
  renderQueuedFiles();
  recomputeSendModel();
}

function clearQueuedFiles() {
  for (const item of state.pendingFiles) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  state.pendingFiles = [];
  renderQueuedFiles();
}

function renderToolLinks(parent, links) {
  if (!Array.isArray(links) || !links.length) return;
  const row = el("div", "ra-tool-actions");
  for (const item of links.slice(0, 4)) {
    const href = safeAssistantPageHref(item?.href);
    if (!href) continue;
    const link = el("a", "ra-tool-action-link", item.label || "Open tool page");
    link.href = href;
    row.append(link);
  }
  if (row.childElementCount) parent.append(row);
}

function chat16sRid(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : "";
}

function persistChatHandoff() {
  persistConversations();
  renderConversations();
}

function chatWorkflowButton(label, onClick, className = "secondary-button small-button") {
  const button = el("button", className, label);
  button.type = "button";
  button.addEventListener("click", () => { void onClick(); });
  return button;
}

function applyChatWorkflowCooldown(button, label, until) {
  const remaining = Number(until) - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) return;
  button.disabled = true;
  button.textContent = label + " · " + Math.ceil(remaining / 1000) + "s";
  window.setTimeout(() => {
    if (!button.isConnected) return;
    button.disabled = false;
    button.textContent = label;
  }, Math.min(remaining, 3600000));
}

function renderChat16sWorkflow(parent, handoff) {
  const fasta = handoff?.payload?.fasta_text;
  if (typeof fasta !== "string" || !fasta.trim()) return;
  const card = el("section", "ra-direct-workflow");
  card.append(el("p", "ra-direct-workflow-title", "Run 16S identification directly from chat"));
  card.append(el("p", "ra-card-note",
    "Nothing leaves this browser until you click the action below. Clicking sends the exact FASTA sequence to NCBI BLASTN and uses the 16S ribosomal RNA database for Bacteria and Archaea. This is an external transfer, not a local-only calculation."));
  const run = handoff.run && typeof handoff.run === "object" ? handoff.run : {};
  const rid = chat16sRid(run.rid);
  if (fasta.length > 10000) {
    card.append(el("p", "ra-tool-error-code",
      "This sequence exceeds the in-chat NCBI BLASTN limit of 10,000 characters. Use the 16S page for the full workflow."));
    parent.append(card);
    return;
  }
  if (!rid) {
    if (run.state === "submission_unknown") {
      card.append(el("p", "ra-tool-error-code",
        run.message || "The submission response was not confirmed. It may already have reached NCBI. Do not submit again automatically; check the 16S page or NCBI before retrying."));
    } else {
      const label = run.state === "submitting" ? "Submitting to NCBI…" : run.state === "rate_limited"
        ? "Try NCBI submission again" : "Send FASTA to NCBI & run BLASTN";
      const button = chatWorkflowButton(label, () => startChat16sWorkflow(handoff), "primary-button small-button");
      if (run.state === "submitting") button.disabled = true;
      if (run.state === "rate_limited") applyChatWorkflowCooldown(button, label, run.retry_at);
      card.append(button);
      if (run.message) card.append(el("p", "ra-tool-error-code", run.message));
    }
    parent.append(card);
    return;
  }

  card.append(chip("NCBI request · " + rid, "yes"));
  if (run.execution_mode === "mock" || rid.startsWith("MOCK")) {
    card.append(el("p", "ra-tool-error-code", "This is synthetic MOCK_NCBI output. No sequence was transmitted to NCBI and it cannot support a biological conclusion."));
    parent.append(card);
    return;
  }
  card.append(el("p", "ra-card-note", "Submitted to NCBI. The assistant checks once a minute and analyzes the hits here when they arrive. Keep this conversation open; NCBI searches can take a long time."));
  if (run.status_message) card.append(el("p", "ra-card-note", run.status_message));

  const status = String(run.status || run.state || "queued").toLowerCase();
  const terminalFailure = ["failed", "error", "unavailable", "status_conflict"].includes(status);
  if (status === "no_hits") {
    card.append(el("p", "ra-card-note", "NCBI completed the search but reported no hits. No taxonomic result was fabricated."));
  } else if (terminalFailure) {
    card.append(el("p", "ra-tool-error-code", "NCBI reported a terminal state: " + status + ". No automatic resubmission will occur."));
  } else if (run.result_too_large === true) {
    card.append(el("p", "ra-card-note", "The returned TSV exceeds the in-chat taxonomy parser limit (65,536 characters). Download the full cached result or use the 16S analysis page."));
    const download = el("a", "ra-tool-action-link", "Download cached NCBI BLAST TSV");
    download.href = "/api/blast/results/" + encodeURIComponent(rid) + "?cached=1";
    download.download = rid + ".tsv";
    card.append(download);
  } else if (run.taxonomy_requested === true) {
    card.append(el("p", "ra-card-note", "The real BLAST TSV has been handed to the Worker-side taxonomy parser. See the next assistant response for parsed hits and conservative verdicts."));
  } else if (status === "complete" || run.result_ready === true) {
    const retrieve = chatWorkflowButton("Retrieve NCBI results & analyze in chat", () => followRun({ handoff, toolId: "workflow.16s-handoff" }, { now: true }));
    applyChatWorkflowCooldown(retrieve, "Retrieve NCBI results & analyze in chat", run.next_result_at);
    card.append(retrieve);
  } else {
    const check = chatWorkflowButton("Check now", () => followRun({ handoff, toolId: "workflow.16s-handoff" }, { now: true }));
    applyChatWorkflowCooldown(check, "Check now", run.next_status_at);
    card.append(check);
  }
  parent.append(card);
}

async function startChat16sWorkflow(handoff) {
  const fasta = handoff?.payload?.fasta_text;
  if (typeof fasta !== "string" || !fasta.trim() || fasta.length > 10000 || state.busy) return;
  handoff.run = { state: "submitting", status: "submitting" };
  persistChatHandoff();
  renderTimeline();
  try {
    const result = await api("/api/assistant/workflows/16s/run", {
      method: "POST",
      body: { fasta, confirm_external_transfer: true }
    });
    const rid = chat16sRid(result?.rid);
    if (!rid) throw new AssistantApiError("NCBI submission returned no confirmed request ID.", 502, "submission_unknown");
    handoff.run = {
      rid,
      state: "queued",
      status: result.status || "queued",
      status_message: "Request accepted; first NCBI status check is available shortly.",
      submitted_at: new Date().toISOString(),
      next_status_at: Date.now() + 10000,
      execution_mode: result.execution_mode === "mock" ? "mock" : "real",
      transmitted: result.transmitted === true
    };
    persistChatHandoff();
    renderTimeline();
  } catch (error) {
    const retryAfter = Number(error?.retryAfterSeconds) || 10;
    if (error?.status === 429) {
      handoff.run = {
        state: "rate_limited",
        retry_at: Date.now() + retryAfter * 1000,
        message: error.message || "NCBI submission is rate-limited. Wait before trying again."
      };
    } else if (error?.status >= 500 || !error?.status || error?.code === "submission_unknown") {
      handoff.run = {
        state: "submission_unknown",
        message: "The submission response was not confirmed (" + (error?.message || "network error") + "). The sequence may already have reached NCBI. Do not click submit again until you check the 16S page or NCBI."
      };
    } else {
      handoff.run = {
        state: "rejected",
        message: error?.message || "The request was rejected before a confirmed submission."
      };
    }
    persistChatHandoff();
    renderTimeline();
  }
}

async function checkChat16sStatus(handoff) {
  const rid = chat16sRid(handoff?.run?.rid);
  if (!rid || state.busy) return;
  try {
    const result = await api("/api/blast/status/" + encodeURIComponent(rid));
    const status = String(result?.status || result?.state || "unknown").toLowerCase();
    handoff.run.status = status;
    handoff.run.state = status;
    handoff.run.status_message = typeof result?.message === "string" ? result.message : "";
    handoff.run.follow_errors = 0;
    handoff.run.next_status_at = Date.now() + 60000;
    if (status === "complete") handoff.run.next_result_at = Date.now() + 10000;
    persistChatHandoff();
    renderTimeline();
  } catch (error) {
    handoff.run.state = handoff.run.status || "queued";
    handoff.run.follow_errors = (handoff.run.follow_errors ?? 0) + 1;
    handoff.run.status_message = error.message || "The status check did not complete.";
    handoff.run.next_status_at = Date.now() + (Number(error?.retryAfterSeconds) || (error?.status === 429 ? 60 : 10)) * 1000;
    persistChatHandoff();
    renderTimeline();
  }
}

async function retrieveChat16sResults(handoff) {
  const rid = chat16sRid(handoff?.run?.rid);
  if (!rid || state.busy) return;
  try {
    const result = await api("/api/blast/results/" + encodeURIComponent(rid) + "?format=json&structured=1");
    // The researcher may have sent a message or changed conversation meanwhile;
    // the analysis below must land in this conversation, so read it again later.
    if (state.busy || !activeHandoffs().some((item) => item.handoff === handoff)) {
      handoff.run.next_result_at = Date.now() + 10000;
      return;
    }
    if (result?.mock === true || result?.outcome === "mock") {
      handoff.run.state = "mock_result";
      handoff.run.execution_mode = "mock";
      handoff.run.status_message = "Synthetic MOCK_NCBI result. No sequence was transmitted to NCBI; no biological interpretation will be generated.";
      persistChatHandoff();
      renderTimeline();
      return;
    }
    if (result?.status === "no_hits" || result?.outcome === "no_hits") {
      handoff.run.status = "no_hits";
      handoff.run.state = "no_hits";
      handoff.run.status_message = result.message || "NCBI reported no hits.";
      persistChatHandoff();
      renderTimeline();
      return;
    }
    const tsv = typeof result?.tsv === "string" ? result.tsv : "";
    if (!tsv) {
      handoff.run.state = "results_unavailable";
      handoff.run.status_message = result?.message || "NCBI did not return a tabular result for this request.";
      persistChatHandoff();
      renderTimeline();
      return;
    }
    handoff.run.status = "complete";
    handoff.run.state = "complete";
    handoff.run.result_ready = true;
    handoff.run.next_result_at = Date.now() + 10000;
    if (tsv.length > 65536) {
      handoff.run.result_too_large = true;
      handoff.run.status_message = "The real NCBI TSV is larger than the supported 65,536-character in-chat taxonomy input.";
      persistChatHandoff();
      renderTimeline();
      return;
    }
    handoff.run.result_retrieved = true;
    // A "tsv:" private-input block is redacted before model inference and
    // deterministically routed to the Worker-side microbiome-16s.taxonomy
    // parser. The parser preserves NCBI-reported top hits while keeping
    // lineage-based consensus unresolved unless a taxonomy map is available.
    handoff.run.taxonomy_requested = true;
    handoff.run.taxonomy_requested_at = new Date().toISOString();
    const provenance = result?.provenance && typeof result.provenance === "object" ? result.provenance : {};
    // Derive only query identifiers and sequence lengths locally. Raw FASTA
    // never enters the next model request; the Worker uses this sidecar to
    // compute coverage when NCBI's standard TSV omits qlen.
    const queryLengths = queryLengthsFromFasta(handoff?.payload?.fasta_text ?? "");
    const boundedQueryLengths = Object.fromEntries(Object.entries(queryLengths)
      .filter(([queryId, length]) => typeof queryId === "string" && queryId.length > 0
        && queryId.length <= 120 && !/[\u0000-\u001f\u007f]/.test(queryId)
        && !["__proto__", "constructor", "prototype"].includes(queryId)
        && Number.isInteger(length) && length >= 1 && length <= 10000)
      .slice(0, 1000));
    const queryLengthsBlock = Object.keys(boundedQueryLengths).length
      ? "query_lengths:\n" + JSON.stringify(boundedQueryLengths) + "\n\n" : "";
    const provenanceLines = [
      "NCBI request ID: " + rid,
      typeof provenance.database === "string" ? "Database: " + provenance.database.slice(0, 120) : "",
      typeof provenance.retrieved_at === "string" ? "Retrieved at: " + provenance.retrieved_at.slice(0, 40) : "",
      typeof provenance.result_format === "string" ? "Result format: " + provenance.result_format.slice(0, 40) : "",
      typeof provenance.parser_schema === "string" ? "Upstream parser schema: " + provenance.parser_schema.slice(0, 40) : "",
      Number.isFinite(provenance.rows_read) ? "Rows read: " + provenance.rows_read : "",
      typeof provenance.sha256 === "string" && /^[a-f0-9]{64}$/i.test(provenance.sha256)
        ? "Result SHA-256: " + provenance.sha256 : "",
      Array.isArray(provenance.warnings) && provenance.warnings.length
        ? "Provider/parser warnings: " + provenance.warnings.slice(0, 5).map((item) => String(item).slice(0, 160)).join(" | ")
        : ""
    ].filter(Boolean).join("\n");
    persistChatHandoff();
    renderTimeline();
    await sendToModel(
      "Analyze this retrieved NCBI BLASTN result for 16S identification. Separate measured hit values from taxonomic interpretation. Treat NCBI scientific names and taxids as hit annotations, not proof of identity. The Worker has no taxonomy lineage map in public chat, so explicitly report when the conservative taxonomy verdict remains unresolved.\n\nNCBI RESULT PROVENANCE\n" + provenanceLines + "\n\n" + queryLengthsBlock + "TSV:\n" + tsv,
      { displayText: "Analyze the retrieved NCBI BLASTN results for request " + rid + " using the Worker-side hit parser and taxonomy tool." }
    );
  } catch (error) {
    handoff.run.state = "complete";
    handoff.run.result_ready = true;
    handoff.run.follow_errors = (handoff.run.follow_errors ?? 0) + 1;
    handoff.run.status_message = error.message || "The result could not be retrieved yet.";
    handoff.run.next_result_at = Date.now() + (Number(error?.retryAfterSeconds) || (error?.status === 429 ? 10 : 10)) * 1000;
    persistChatHandoff();
    renderTimeline();
  }
}


function renderChatPhyloWorkflow(parent, handoff) {
  const fasta = handoff?.payload?.fasta_text;
  if (typeof fasta !== "string" || !fasta.trim()) return;
  const card = el("section", "ra-direct-workflow");
  card.append(el("p", "ra-direct-workflow-title", "Run phylogenetics directly from chat"));
  card.append(el("p", "ra-card-note",
    "Nothing leaves this browser until you click the action below. Clicking sends this exact FASTA to Galaxy Europe for MAFFT multiple-sequence alignment and IQ-TREE inference. This is an external workflow; the Worker will recheck the reviewed sequence fingerprint, provider availability and usage policy."));
  const run = handoff.run && typeof handoff.run === "object" ? handoff.run : {};
  const records = Number(handoff.records ?? handoff.payload?.records ?? 0);
  if (fasta.length > 65536) {
    card.append(el("p", "ra-tool-error-code",
      "This FASTA exceeds the 65,536-character in-chat limit. Use the phylogenetics page to handle a larger dataset."));
    parent.append(card);
    return;
  }
  if (records < 3) {
    card.append(el("p", "ra-tool-error-code",
      "Galaxy phylogenetics needs at least three distinct, non-empty DNA sequences. Add sequences before running the workflow."));
    parent.append(card);
    return;
  }
  if (run.state === "submission_unknown") {
    card.append(chip("Submission status unknown", "no"));
    card.append(el("p", "ra-tool-error-code",
      run.message || "The Galaxy submission response was not confirmed. The request may have reached Galaxy. Do not submit again; open the phylogenetics page to inspect the existing run."));
    parent.append(card);
    return;
  }
  if (!run.state || run.state === "rejected") {
    const label = "Send FASTA to Galaxy & run MAFFT + IQ-TREE";
    const button = chatWorkflowButton(label, () => startChatPhyloWorkflow(handoff), "primary-button small-button");
    card.append(button);
    if (run.message) card.append(el("p", "ra-tool-error-code", run.message));
    parent.append(card);
    return;
  }
  if (run.state === "submitting") {
    const button = chatWorkflowButton("Submitting approved workflow…", () => {}, "primary-button small-button");
    button.disabled = true;
    card.append(button);
    parent.append(card);
    return;
  }
  if (run.state === "pending") {
    card.append(chip("Galaxy workflow running", "yes"));
    const steps = Array.isArray(run.provenance) ? run.provenance
      .filter((step) => ["galaxy_mafft", "galaxy_iqtree"].includes(step.step_id)) : [];
    for (const step of steps) {
      const label = step.step_id === "galaxy_mafft" ? "MAFFT alignment" : "IQ-TREE inference";
      card.append(el("p", "ra-card-note", label + ": " + (step.status || "waiting")));
    }
    const check = chatWorkflowButton("Check now", () => followRun({ handoff, toolId: "workflow.phylo-handoff" }, { now: true }));
    card.append(check);
    if (run.message) card.append(el("p", "ra-card-note", run.message));
    parent.append(card);
    return;
  }
  if (run.state === "completed") {
    card.append(chip("Workflow completed", "yes"));
    const validation = run.validation ?? {};
    const fields = {
      "Validation": validation.status || "not reported",
      "Aligned sequences": Number.isFinite(validation.alignment_records) ? validation.alignment_records : null,
      "Tree taxa": Array.isArray(validation.tree_taxa) ? validation.tree_taxa.length : null,
      "Tree source": run.tree_source || "verified output not reported",
      "MAFFT version": run.tool_versions?.mafft || null,
      "IQ-TREE version": run.tool_versions?.iqtree || null
    };
    const warnings = Array.isArray(validation.warnings) ? validation.warnings : [];
    if (warnings.length) fields["Warnings"] = warnings.slice(0, 5);
    renderExternalResultCard(card, {
      title: "Verified Galaxy phylogenetics result",
      fields,
      note: "The alignment and tree were retrieved from Galaxy and passed the Worker validation checks shown above. This is research-use output, not publication-grade validation or proof of evolutionary history."
    });
    const downloads = el("div", "ra-tool-actions");
    if (typeof run.tree_newick === "string" && run.tree_newick) {
      const action = downloadAssistantArtifact({
        filename: "phylogenetic-tree.newick",
        name: "Newick tree",
        mime_type: "text/plain",
        encoding: "utf8",
        content: run.tree_newick
      }, card);
      if (action) downloads.append(action);
    }
    if (typeof run.alignment_text === "string" && run.alignment_text) {
      const action = downloadAssistantArtifact({
        filename: "mafft-alignment.fasta",
        name: "MAFFT alignment",
        mime_type: "text/plain",
        encoding: "utf8",
        content: run.alignment_text
      }, card);
      if (action) downloads.append(action);
    }
    if (downloads.childElementCount) card.append(downloads);
    if (!run.tree_download_available || !run.alignment_download_available) {
      card.append(el("p", "ra-card-note",
        "One or more result files exceeded the browser-local chat history limit. Open the phylogenetics page to inspect the stored run."));
    }
    parent.append(card);
    return;
  }
  card.append(chip("Workflow not completed", "no"));
  card.append(el("p", "ra-tool-error-code",
    run.message || run.error || "The Galaxy workflow did not complete. No result was fabricated and no automatic resubmission will occur."));
  parent.append(card);
}

async function startChatPhyloWorkflow(handoff) {
  const fasta = handoff?.payload?.fasta_text;
  if (typeof fasta !== "string" || !fasta.trim() || fasta.length > 65536 || state.busy) return;
  const filename = String(handoff?.payload?.filename || "phylo.fasta").slice(0, 100);
  const objective = "Align homologous DNA sequences with MAFFT and infer a phylogenetic tree with IQ-TREE";
  handoff.run = { state: "submitting", filename, objective };
  persistChatHandoff();
  renderTimeline();
  try {
    const result = await submitPhyloChatWorkflow({ fasta, filename, objective });
    const run = compactPhyloChatResult(result.body, {
      filename, objective, reviewed_input_sha256: result.reviewed_input_sha256
    });
    if (!result.ok && run.state !== "pending" && run.state !== "completed") {
      const hasJob = Boolean(run.provider_jobs?.mafft || run.provider_jobs?.iqtree);
      run.state = result.status >= 500 && !hasJob ? "submission_unknown" : "rejected";
      run.message = run.error || "The workflow was refused before a completed result was confirmed.";
    }
    handoff.run = run;
    persistChatHandoff();
    renderTimeline();
  } catch (error) {
    handoff.run = {
      state: "submission_unknown",
      filename,
      objective,
      message: "The Galaxy submission response was not confirmed (" + (error?.message || "network error")
        + "). Galaxy may already have accepted the job. Do not click Run again; open the phylogenetics page to inspect the existing run."
    };
    persistChatHandoff();
    renderTimeline();
  }
}

async function checkChatPhyloWorkflow(handoff) {
  if (state.busy || !handoff?.run || handoff.run.state !== "pending") return;
  const fasta = handoff?.payload?.fasta_text;
  if (typeof fasta !== "string" || !fasta) return;
  const run = handoff.run;
  try {
    const result = await advancePhyloChatWorkflow(run, {
      fasta,
      filename: String(handoff?.payload?.filename || run.filename || "phylo.fasta").slice(0, 100),
      objective: String(run.objective || "Align homologous DNA sequences and infer a phylogenetic tree").slice(0, 500)
    });
    handoff.run = {
      ...result.run,
      next_check_at: Date.now() + 20000,
      follow_errors: 0,
      message: result.message || (result.kind === "pending"
        ? "Galaxy is still working. The assistant checks by itself and shows the tree here. Keep this conversation open."
        : result.kind === "completed" ? "" : result.run?.error || "")
    };
    persistChatHandoff();
    renderTimeline();
  } catch (error) {
    if (error?.code === "resume_submission_unknown") {
      handoff.run = {
        ...run,
        state: "submission_unknown",
        message: "The Galaxy recovery request response was not confirmed. A continuation job may have been accepted. Do not retry automatically; inspect the existing run on the phylogenetics page."
      };
    } else {
      handoff.run = {
        ...run,
        state: "pending",
        follow_errors: (run.follow_errors ?? 0) + 1,
        next_check_at: Date.now() + 30000,
        message: error?.message || "Galaxy job status could not be read. The existing job was not resubmitted."
      };
    }
    persistChatHandoff();
    renderTimeline();
  }
}

// ------------------------------------------------- runs started from the chat

function refreshTimeline() {
  // A reply in progress owns the timeline; it re-renders when it finishes.
  if (!state.busy) renderTimeline();
}

function renderRunSteps(parent, steps) {
  const list = el("ol", "ra-run-steps");
  for (const step of steps) {
    const words = { succeeded: "done", running: "running", failed: "failed", unavailable: "not available" };
    const item = el("li", "", MICROBIOME_STEPS[step.id] ?? step.id);
    item.dataset.state = step.status;
    item.append(el("span", "ra-run-step-state", words[step.status] ?? "waiting"));
    list.append(item);
  }
  if (list.childElementCount) parent.append(list);
}

function runPageLink(parent, label, href) {
  const row = el("div", "ra-tool-actions");
  const link = el("a", "ra-tool-action-link", label);
  link.href = href;
  row.append(link);
  parent.append(row);
}

function renderChatMicrobiomeWorkflow(parent, handoff) {
  const card = el("section", "ra-direct-workflow");
  const run = handoff.run ?? {};
  const inputs = state.microbiomeInputs.get(state.activeId);
  const missing = missingMicrobiomeFiles(inputs);
  card.append(el("p", "ra-direct-workflow-title", "Microbiome analysis"));
  if (state.startingRuns.has(handoff)) {
    const button = chatWorkflowButton("Checking files and starting…", () => {}, "primary-button small-button");
    button.disabled = true;
    card.append(button);
  } else if (run.state === "running") {
    const done = (run.steps ?? []).filter((step) => ["succeeded", "unavailable"].includes(step.status)).length;
    card.append(chip(run.steps?.length ? `Running · ${done} of ${run.steps.length} steps finished` : "Running", "yes"));
    renderRunSteps(card, run.steps ?? []);
    card.append(el("p", "ra-card-note", "The assistant runs every step and shows the results here. Keep this conversation open; a small run usually takes about an hour."));
    if (run.message) {
      card.append(el("p", "ra-tool-error-code", run.message));
      card.append(chatWorkflowButton("Check now", () => followRun({ handoff, toolId: "workflow.microbiome-handoff" }, { now: true })));
    }
  } else if (run.state === "succeeded") {
    renderMicrobiomeResult(card, run);
  } else {
    if (run.message) card.append(el("p", "ra-tool-error-code", run.message));
    if (missing.length) {
      card.append(el("p", "ra-card-note", `Attach ${missing.join(", ")} to a message here and the assistant runs the whole analysis. You can also try it with the example dataset.`));
      card.append(chatWorkflowButton("Run with example dataset", () => startChatMicrobiomeWorkflow(handoff, EXAMPLE_DATASET)));
    } else {
      card.append(el("p", "ra-card-note", `Ready: ${[inputs.reads, inputs.barcodes, inputs.metadata].map((file) => file.name).join(", ")}. Nothing is sent until you select Run analysis. That sends these three files to Galaxy Europe, and the assistant does the rest.`));
      card.append(chatWorkflowButton(run.retry ? "Start a new run" : "Run analysis",
        () => startChatMicrobiomeWorkflow(handoff, inputs), "primary-button small-button"));
    }
  }
  parent.append(card);
}

function renderMicrobiomeResult(card, run) {
  const result = run.result ?? {};
  card.append(chip(run.reopened ? "Finished · stored result of an earlier run" : "Finished", "yes"));
  renderExternalResultCard(card, { fields: {
    "Samples": result.samples, "Sequence variants": result.variants, "Assigned reads": result.reads,
    "Rarefied to": result.rarefied_to === null ? null : `${result.rarefied_to} reads per sample` } });
  const rows = new Map();
  for (const item of result.composition ?? []) rows.set(item.sample, item.top.join(", "));
  for (const item of result.alpha ?? []) {
    rows.set(item.sample, [rows.get(item.sample), `Shannon ${item.shannon ?? "not available"}, ${item.observed ?? "?"} variants`].filter(Boolean).join(" · "));
  }
  itemsBlock(card, "Per sample", [...rows].map(([sample, text]) => `${sample}: ${text}`));
  if (result.pcoa?.length > 1) {
    const plot = renderAssistantVisualization({ kind: "microbiome_result", title: "Differences between samples", metrics: [],
      charts: [{ type: "scatter", title: "PCoA (Bray–Curtis)", data: result.pcoa }] });
    if (plot) card.append(plot);
  }
  itemsBlock(card, "Not available", result.unavailable);
  runPageLink(card, "Open full results", `microbiome.html?run_id=${encodeURIComponent(run.run_id)}`);
}

async function startChatMicrobiomeWorkflow(handoff, inputs) {
  if (state.startingRuns.has(handoff) || handoff.run?.state === "running") return;
  const retryFailed = handoff.run?.retry === true;
  state.startingRuns.add(handoff);
  refreshTimeline();
  try {
    handoff.run = await startMicrobiomeRun(microbiomePayload(inputs), { retryFailed });
  } catch (error) {
    // Repeating a start is safe: the Worker reopens a run with the same files.
    handoff.run = { state: "rejected", retry: retryFailed, message: error?.message || "The run could not be started." };
  } finally {
    state.startingRuns.delete(handoff);
  }
  persistChatHandoff();
  refreshTimeline();
}

async function stepChatMicrobiomeWorkflow(handoff) {
  if (handoff.run.state === "succeeded") {
    if (state.busy || !activeHandoffs().some((item) => item.handoff === handoff)) return;
    handoff.run.explain = false;
    persistChatHandoff();
    await sendToModel(microbiomeSummaryText(handoff.run.result), { displayText: "Explain these microbiome results." });
    return;
  }
  try {
    const reopened = handoff.run.reopened === true;
    const next = await stepMicrobiomeRun(handoff.run);
    handoff.run = { ...next, explain: next.state === "succeeded" };
    // A reopened run that is still unfinished is continued like a new one.
    if (reopened && next.state === "succeeded") handoff.run.reopened = true;
  } catch (error) {
    const errors = (handoff.run.follow_errors ?? 0) + 1;
    handoff.run = { ...handoff.run, follow_errors: errors, next_check_at: Date.now() + 15000, message: error?.message || "The run status could not be read." };
  }
}

function renderChatProteinWorkflow(parent, handoff) {
  const card = el("section", "ra-direct-workflow");
  const run = handoff.run ?? {};
  card.append(el("p", "ra-direct-workflow-title", "Protein annotation"));
  if (state.startingRuns.has(handoff)) {
    const button = chatWorkflowButton("Looking up families and domains…", () => {}, "primary-button small-button");
    button.disabled = true;
    card.append(button);
  } else if (run.state === "succeeded") {
    card.append(chip("Finished", "yes"));
    for (const protein of run.proteins ?? []) {
      card.append(el("h4", "ra-section-title", `${protein.id}${protein.length ? ` · ${protein.length} residues` : ""}`));
      if (protein.entries.length) renderExternalResultCard(card, { entries: protein.entries });
      else card.append(el("p", "ra-card-note", "InterPro has no published matches for this exact sequence. This does not mean it has no domains; a new InterProScan search can be started on the Protein page."));
    }
    card.append(el("p", "ra-card-note", "These are published InterPro matches for the exact sequence, not a new scan."));
    if (!run.proteins?.every((protein) => protein.entries.length)) proteinPageLink(card, handoff);
  } else {
    if (run.message) card.append(el("p", "ra-tool-error-code", run.message));
    card.append(el("p", "ra-card-note", "Nothing is sent until you select Annotate protein. That looks up published InterPro matches for your exact sequence and shows them here."));
    card.append(chatWorkflowButton("Annotate protein", () => startChatProteinWorkflow(handoff), "primary-button small-button"));
  }
  parent.append(card);
}

function proteinPageLink(card, handoff) {
  renderHandoffPageLink(card, { ...handoff, label: "Open the Protein page with this sequence", destination: "" });
}

async function startChatProteinWorkflow(handoff) {
  if (state.startingRuns.has(handoff)) return;
  state.startingRuns.add(handoff);
  refreshTimeline();
  try {
    handoff.run = await runProteinAnnotation({ fasta: handoff.payload.fasta_text, filename: handoff.payload.filename });
  } catch (error) {
    handoff.run = { state: "rejected", message: error?.message || "The annotation did not complete." };
  } finally {
    state.startingRuns.delete(handoff);
  }
  persistChatHandoff();
  refreshTimeline();
}

// ------------------------------------------------------- agent workflow plans
//
// The Worker plans with the platform's real tools and runs the platform steps.
// After one "Run all steps" click this page runs the rest through the same
// Worker routes the tool pages use, passing each output to the step that needs
// it, then asks the model to summarize the real results.

function agentError(message, { transient = false, unconfirmed = false, retryAfterMs = 0 } = {}) {
  const error = new Error(message);
  error.transient = transient;
  error.unconfirmed = unconfirmed;
  error.retryAfterMs = retryAfterMs;
  return error;
}

// A refused start that sent nothing (429) and a failed status check of an
// existing job are safe to retry; an unconfirmed start never is.
function agentApiError(error, starting) {
  const status = Number(error?.status) || 0;
  const message = error?.message || "The request did not complete.";
  if (status === 429) return agentError(message, { transient: true, retryAfterMs: (error.retryAfterSeconds || 30) * 1000 });
  if (!status || status >= 500) return starting ? agentError(message, { unconfirmed: true }) : agentError(message, { transient: true });
  return agentError(message);
}

const PHYLO_OBJECTIVE = "Align homologous DNA sequences with MAFFT and infer a phylogenetic tree with IQ-TREE";

// One short line per protein, so every record fits in the step summary.
function proteinAnnotationSummary(proteins) {
  const lines = [];
  let used = 0;
  for (const [index, protein] of proteins.entries()) {
    const names = (protein.entries ?? []).slice(0, 3).map((entry) => String(entry.name ?? "").slice(0, 60)).filter(Boolean);
    const line = `protein ${index + 1} (${protein.length ?? "?"} aa): ${names.length ? names.join("; ") : "no published InterPro matches"}`;
    if (used + line.length > MAX_STEP_SUMMARY - 60) {
      lines.push(`and ${proteins.length - index} more proteins (see the table in the chat)`);
      break;
    }
    lines.push(line);
    used += line.length + 3;
  }
  return lines.join(" | ");
}

function phyloSummary(run) {
  const validation = run.validation ?? {};
  return [
    Number.isFinite(validation.alignment_records) ? `alignment of ${validation.alignment_records} sequences` : "",
    Array.isArray(validation.tree_taxa) ? `tree with ${validation.tree_taxa.length} tips` : "",
    validation.status ? `validation ${validation.status}` : "",
    run.tool_versions?.mafft ? `MAFFT ${run.tool_versions.mafft}` : "",
    run.tool_versions?.iqtree ? `IQ-TREE ${run.tool_versions.iqtree}` : ""
  ].filter(Boolean).join(", ");
}

const AGENT_EXECUTORS = Object.freeze({
  blast_16s: {
    async start({ fasta }) {
      let result;
      try {
        result = await api("/api/assistant/workflows/16s/run", { method: "POST", body: { fasta, confirm_external_transfer: true } });
      } catch (error) { throw agentApiError(error, true); }
      const rid = chat16sRid(result?.rid);
      if (!rid) throw agentError("NCBI returned no request ID.", { unconfirmed: true });
      if (result.execution_mode === "mock" || rid.startsWith("MOCK")) {
        return { status: "failed", message: "This server returned a synthetic NCBI result, so nothing was searched." };
      }
      return { status: "running", job: { rid, complete: false }, next_at: Date.now() + 10000, message: `Sent to NCBI (request ${rid}). Waiting for the search to finish.` };
    },
    async poll({ job, fasta }) {
      const rid = chat16sRid(job?.rid);
      if (!rid) return { status: "failed", message: "The NCBI request ID was lost." };
      if (!job.complete) {
        let result;
        try { result = await api("/api/blast/status/" + encodeURIComponent(rid)); } catch (error) { throw agentApiError(error, false); }
        const status = String(result?.status || result?.state || "unknown").toLowerCase();
        if (status === "complete") return { status: "running", job: { ...job, complete: true }, next_at: Date.now() + 10000, message: `NCBI finished request ${rid}. Fetching the hits.` };
        if (status === "no_hits") return { status: "succeeded", output: { rid, no_hits: true }, summary: `NCBI request ${rid}: the search found no hits.` };
        if (["failed", "error", "unavailable", "status_conflict"].includes(status)) {
          return { status: "failed", message: `NCBI reported "${status}" for request ${rid}.${result?.message ? " " + String(result.message).slice(0, 200) : ""}` };
        }
        // The platform allows one NCBI status check per request ID per minute.
        return { status: "running", job, next_at: Date.now() + 61000, message: `NCBI request ${rid}: ${status}. NCBI searches can take several minutes.` };
      }
      let result;
      try { result = await api("/api/blast/results/" + encodeURIComponent(rid) + "?format=json&structured=1"); } catch (error) { throw agentApiError(error, false); }
      if (result?.mock === true || result?.outcome === "mock") return { status: "failed", message: "NCBI returned a synthetic result, so it was not used." };
      if (result?.status === "no_hits" || result?.outcome === "no_hits") return { status: "succeeded", output: { rid, no_hits: true }, summary: `NCBI request ${rid}: the search found no hits.` };
      const tsv = typeof result?.tsv === "string" ? result.tsv : "";
      if (!tsv) return { status: "failed", message: result?.message || `NCBI returned no hit table for request ${rid}.` };
      const rows = tsv.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith("#")).length;
      return {
        status: "succeeded",
        summary: `NCBI request ${rid}: ${rows} hit rows`,
        output: { rid, tsv: tsv.length <= 65536 ? tsv : null, too_large: tsv.length > 65536, query_lengths: queryLengthsFromFasta(fasta) },
        result: { rid, rows }
      };
    }
  },
  taxonomy: {
    async start({ outputs }) {
      const blast = outputs?.blast_16s ?? {};
      if (blast.no_hits) return { status: "skipped", message: "NCBI found no hits, so there was nothing to classify." };
      if (!blast.tsv) {
        return { status: "failed", message: "The BLAST hit table is larger than the 65,536 characters the chat taxonomy step accepts. Download it from the step above." };
      }
      const lengths = Object.fromEntries(Object.entries(blast.query_lengths ?? {})
        .filter(([id, length]) => id && id.length <= 120 && Number.isInteger(length) && length >= 1 && length <= 10000).slice(0, 1000));
      let body;
      try {
        body = await api("/api/assistant/agent/step", { method: "POST", body: { capability: "taxonomy", tsv_text: blast.tsv, query_lengths: lengths } });
      } catch (error) { throw agentApiError(error, false); }
      return { status: "succeeded", summary: body?.summary || "", result: { event: body?.event ?? null } };
    }
  },
  phylogeny: {
    async start({ fasta, filename }) {
      let result;
      try {
        result = await submitPhyloChatWorkflow({ fasta, filename, objective: PHYLO_OBJECTIVE });
      } catch (error) {
        throw agentError(`Galaxy did not confirm the submission (${error?.message || "network error"}).`, { unconfirmed: true });
      }
      const run = compactPhyloChatResult(result.body, { filename, objective: PHYLO_OBJECTIVE, reviewed_input_sha256: result.reviewed_input_sha256 });
      if (run.state === "completed") return { status: "succeeded", summary: phyloSummary(run), result: run };
      if (run.state === "pending") return { status: "running", job: run, next_at: Date.now() + 20000, message: "Galaxy is aligning the sequences and building the tree." };
      const hasJob = Boolean(run.provider_jobs?.mafft || run.provider_jobs?.iqtree);
      if (result.status >= 500 && !hasJob) throw agentError(run.error || "Galaxy did not confirm the submission.", { unconfirmed: true });
      return { status: "failed", message: run.error || "Galaxy refused the workflow before it started." };
    },
    async poll({ job, fasta, filename }) {
      let result;
      try {
        result = await advancePhyloChatWorkflow(job, { fasta, filename, objective: PHYLO_OBJECTIVE });
      } catch (error) {
        if (error?.code === "resume_submission_unknown") return { status: "failed", message: "Galaxy did not confirm a continuation job, so it was not sent again." };
        throw agentError(error?.message || "The Galaxy status could not be read.", { transient: true });
      }
      if (result.kind === "completed") return { status: "succeeded", summary: phyloSummary(result.run), result: result.run };
      if (result.kind === "pending") {
        const steps = (result.run?.provenance ?? []).filter((item) => ["galaxy_mafft", "galaxy_iqtree"].includes(item.step_id))
          .map((item) => `${item.step_id === "galaxy_mafft" ? "MAFFT alignment" : "IQ-TREE"}: ${item.status || "waiting"}`).join(" · ");
        return { status: "running", job: result.run, next_at: Date.now() + 20000, message: steps || "Galaxy is still working." };
      }
      return { status: "failed", message: result.run?.error || result.message || "The Galaxy workflow did not complete." };
    }
  },
  protein_annotation: {
    async start({ fasta, filename }) {
      let result;
      try { result = await runProteinAnnotation({ fasta, filename }); } catch (error) { throw agentApiError(error, false); }
      const proteins = result.proteins ?? [];
      return { status: "succeeded", summary: proteinAnnotationSummary(proteins), result: { proteins } };
    }
  }
});

function agentRunFor(handoff) {
  if (!handoff.run || typeof handoff.run !== "object" || !handoff.run.steps) handoff.run = initialAgentRun(handoff);
  return handoff.run;
}

function agentHasResults(handoff) {
  return Object.values(agentRunFor(handoff).steps).some((step) => step.status === "succeeded");
}

function startAgentPlan(handoff) {
  const run = agentRunFor(handoff);
  if (run.state !== "ready" || typeof handoff.payload?.fasta_text !== "string") return;
  approveAgentRun(run);
  persistChatHandoff();
  refreshTimeline();
  followRun({ handoff, toolId: AGENT_PLAN_TOOL_ID }, { now: true });
}

async function stepAgentPlan(handoff) {
  const run = agentRunFor(handoff);
  if (run.state === "finished") {
    if (run.summarized || state.busy || !agentHasResults(handoff)
        || !activeHandoffs().some((item) => item.handoff === handoff)) return;
    run.summarized = true;
    persistChatHandoff();
    await sendToModel(agentSummaryText(handoff, run), { displayText: "Summarize the results of this workflow." });
    return;
  }
  await advanceAgentRun(handoff, run, AGENT_EXECUTORS, {
    context: { fasta: handoff.payload?.fasta_text ?? "", filename: String(handoff.filename || "input.fasta").slice(0, 100) }
  });
}

function agentDueAt(handoff) {
  const run = agentRunFor(handoff);
  if (run.state === "running") return nextAgentDue(handoff, run) ?? 0;
  if (run.state === "finished" && !run.summarized && agentHasResults(handoff)) return 0;
  return null;
}

function renderAgentStepResult(item, stepId, stepState) {
  const result = stepState.result;
  if (!result || stepState.status !== "succeeded") return;
  if (stepId === "taxonomy" && result.event?.result_card) {
    renderExternalResultCard(item, result.event.result_card);
    const visualization = renderAssistantVisualization(result.event.visualization);
    if (visualization) item.append(visualization);
    const downloads = el("div", "ra-tool-actions");
    for (const file of (result.event.artifacts ?? []).slice(0, 3)) {
      const action = downloadAssistantArtifact(file, item);
      if (action) downloads.append(action);
    }
    if (downloads.childElementCount) item.append(downloads);
  } else if (stepId === "blast_16s" && chat16sRid(result.rid)) {
    const download = el("a", "ra-tool-action-link", "Download the NCBI hit table (TSV)");
    download.href = "/api/blast/results/" + encodeURIComponent(result.rid) + "?cached=1";
    download.download = result.rid + ".tsv";
    const row = el("div", "ra-tool-actions");
    row.append(download);
    item.append(row);
  } else if (stepId === "phylogeny") {
    const downloads = el("div", "ra-tool-actions");
    for (const [content, filename, name] of [[result.tree_newick, "phylogenetic-tree.newick", "Newick tree"], [result.alignment_text, "mafft-alignment.fasta", "MAFFT alignment"]]) {
      if (typeof content !== "string" || !content) continue;
      const action = downloadAssistantArtifact({ filename, name, mime_type: "text/plain", encoding: "utf8", content }, item);
      if (action) downloads.append(action);
    }
    if (downloads.childElementCount) item.append(downloads);
  } else if (stepId === "protein_annotation") {
    for (const protein of result.proteins ?? []) {
      item.append(el("p", "ra-agent-step-note", `${protein.id}${protein.length ? ` · ${protein.length} residues` : ""}`));
      if (protein.entries.length) renderExternalResultCard(item, { entries: protein.entries });
      else item.append(el("p", "ra-agent-step-where", "No published InterPro matches for this exact sequence. A new InterProScan search can be started on the Protein page."));
    }
  }
}

function renderAgentPlan(parent, handoff) {
  const run = agentRunFor(handoff);
  const steps = Array.isArray(handoff.steps) ? handoff.steps : [];
  const card = el("section", "ra-direct-workflow ra-agent-plan");
  card.append(el("p", "ra-direct-workflow-title", "Workflow plan"));
  if (Array.isArray(handoff.tasks) && handoff.tasks.length) {
    card.append(el("p", "ra-card-note", `Your request: ${handoff.tasks.join(", ")}.`));
  }
  const progress = agentProgress(handoff, run);
  const chipText = !progress.total ? "Nothing to run"
    : run.state === "ready" ? "Waiting for your approval"
      : run.state === "running" ? `Running · ${progress.done} of ${progress.total} steps finished`
        : `Finished · ${progress.succeeded} of ${progress.total} steps succeeded`;
  card.append(chip(chipText, !progress.total || (run.state === "finished" && progress.failed) ? "no" : "yes"));

  const list = el("ol", "ra-agent-steps");
  list.hidden = !steps.length;
  for (const step of steps) {
    const stepState = run.steps[step.id] ?? { status: "blocked" };
    const item = el("li", "ra-agent-step");
    item.dataset.state = stepState.status;
    const head = el("div", "ra-agent-step-head");
    head.append(el("span", "ra-agent-step-title", step.title), el("span", "ra-agent-step-state", STEP_STATUS_WORDS[stepState.status] ?? stepState.status));
    item.append(head);
    item.append(el("p", "ra-agent-step-where", step.runs_on === "external" && step.destination
      ? `Runs on ${step.destination}` : step.depends_on?.length ? "Runs on the platform, using the previous step's result" : "Runs on the platform"));
    const note = stepState.status === "succeeded" ? stepState.summary : stepState.message;
    if (note) item.append(el("p", "ra-agent-step-note", note));
    renderAgentStepResult(item, step.id, stepState);
    list.append(item);
  }
  card.append(list);

  if (Array.isArray(handoff.unknown_tools) && handoff.unknown_tools.length) {
    card.append(el("p", "ra-tool-error-code", `No tool on this platform is called ${handoff.unknown_tools.join(" or ")}. The steps above use the platform's own tools.`));
  }
  if (Array.isArray(handoff.unsupported) && handoff.unsupported.length) {
    card.append(el("p", "ra-tool-error-code", `Not available on this platform: ${handoff.unsupported.join(", ")}. Nothing was run in its place.`));
  }
  for (const note of (handoff.notes ?? []).slice(0, 4)) card.append(el("p", "ra-card-note", note));

  if (run.state === "ready") {
    const destinations = Array.isArray(handoff.destinations) ? handoff.destinations : [];
    card.append(el("p", "ra-card-note", destinations.length
      ? `Nothing has been sent yet. Run all steps sends your sequences to ${destinations.join(" and ")}; I then run every step in order and summarize the results here.`
      : "Run all steps starts the remaining steps; I then summarize the results here."));
    card.append(chatWorkflowButton("Run all steps", () => startAgentPlan(handoff), "primary-button small-button"));
  } else if (run.state === "running") {
    card.append(el("p", "ra-card-note", "I am running the steps and will summarize the results here. Keep this conversation open; searches on NCBI and Galaxy can take several minutes."));
    card.append(chatWorkflowButton("Check now", () => followRun({ handoff, toolId: AGENT_PLAN_TOOL_ID }, { now: true })));
  }
  parent.append(card);
}

// Follows started runs to their result, so nobody has to press "check". Only
// the open conversation is followed, one step at a time.
const MAX_FOLLOW_ERRORS = 8;
const FINISHED_16S = ["no_hits", "failed", "error", "unavailable", "status_conflict", "mock_result", "results_unavailable"];

function activeHandoffs() {
  return (activeConversation()?.messages ?? []).flatMap((message) => (Array.isArray(message.payload?.tool_activity) ? message.payload.tool_activity : [])
    .filter((item) => item?.handoff).map((item) => ({ handoff: item.handoff, toolId: item.tool_id })));
}

function runReference({ handoff, toolId }) {
  if (toolId === AGENT_PLAN_TOOL_ID) return /^agent_[0-9a-f]{16}$/.test(String(handoff.plan_id ?? "")) ? handoff.plan_id : "";
  const run = handoff.run ?? {};
  if (toolId === "workflow.16s-handoff") return chat16sRid(run.rid);
  if (toolId === "workflow.phylo-handoff") return String(run.provider_jobs?.mafft ?? "");
  return String(run.run_id ?? "");
}

function followDueAt({ handoff, toolId }) {
  if (toolId === AGENT_PLAN_TOOL_ID) return agentDueAt(handoff);
  const run = handoff.run;
  if (!run) return null;
  if (toolId === "workflow.16s-handoff") {
    const status = String(run.status || run.state || "").toLowerCase();
    if (!chat16sRid(run.rid) || run.execution_mode === "mock" || FINISHED_16S.includes(status) || FINISHED_16S.includes(run.state)
        || run.taxonomy_requested || run.result_too_large) return null;
    return (status === "complete" || run.result_ready ? run.next_result_at : run.next_status_at) || 0;
  }
  if (toolId === "workflow.phylo-handoff") return ["pending", "checking"].includes(run.state) ? run.next_check_at || 0 : null;
  if (toolId === "workflow.microbiome-handoff") {
    return run.state === "running" ? run.next_check_at || 0 : run.state === "succeeded" && run.explain ? 0 : null;
  }
  return null;
}

// One browser tab follows a run: two tabs could submit the next Galaxy job
// twice. The lock is held until that tab closes.
const heldRuns = new Map();
async function holdRun(entry) {
  const key = runReference(entry);
  if (!key) return false;
  if (!navigator.locks || heldRuns.has(key)) return true;
  const held = await new Promise((resolve) => {
    navigator.locks.request("sbt-assistant-run-" + key, { ifAvailable: true }, (lock) => {
      resolve(Boolean(lock));
      return lock ? new Promise(() => {}) : undefined;
    }).catch(() => resolve(false));
  });
  if (!held) return false;
  heldRuns.set(key, true);
  // Another tab may have moved this run on since this tab loaded.
  const stored = loadConversations().flatMap((item) => item.messages).flatMap((message) => message.payload?.tool_activity ?? [])
    .find((item) => item?.handoff?.run && item.tool_id === entry.toolId && runReference({ handoff: item.handoff, toolId: item.tool_id }) === key);
  if (stored) entry.handoff.run = stored.handoff.run;
  return true;
}

let following = false;
async function followRun(entry, { now = false } = {}) {
  if (following || state.busy) return;
  following = true;
  try {
    if (!await holdRun(entry)) {
      if (now) showError("Another open tab is already following this run.");
      return;
    }
    const { handoff, toolId } = entry;
    if (followDueAt(entry) === null) return refreshTimeline();
    if (now) handoff.run.follow_errors = 0;
    const visible = () => JSON.stringify(handoff.run, (key, value) => (/^next_|^follow_errors$/.test(key) ? undefined : value));
    const before = visible();
    if (toolId === "workflow.16s-handoff") {
      const ready = String(handoff.run.status).toLowerCase() === "complete" || handoff.run.result_ready;
      await (ready ? retrieveChat16sResults(handoff) : checkChat16sStatus(handoff));
    } else if (toolId === "workflow.phylo-handoff") {
      handoff.run.state = "pending";
      await checkChatPhyloWorkflow(handoff);
    } else if (toolId === AGENT_PLAN_TOOL_ID) {
      await stepAgentPlan(handoff);
    } else await stepChatMicrobiomeWorkflow(handoff);
    persistChatHandoff();
    if (visible() !== before) refreshTimeline();
  } finally { following = false; }
}

async function followRuns() {
  for (const entry of activeHandoffs()) {
    const due = followDueAt(entry);
    if (due === null || due > Date.now() || (entry.handoff.run.follow_errors ?? 0) >= MAX_FOLLOW_ERRORS) continue;
    await followRun(entry);
  }
}

function scheduleFollowing() {
  window.setTimeout(async () => {
    try { await followRuns(); } catch { /* the next tick tries again */ }
    scheduleFollowing();
  }, 1500);
}

function attachMicrobiomeRun(files) {
  const conversation = activeConversation();
  if (!conversation) return;
  state.microbiomeInputs.set(conversation.id, files);
  const reply = conversation.messages.at(-1);
  if (!missingMicrobiomeFiles(files).length && reply && ["chat", "error"].includes(reply.kind)) {
    const activity = Array.isArray(reply.payload.tool_activity) ? reply.payload.tool_activity : [];
    if (!activity.some((item) => item?.tool_id === "workflow.microbiome-handoff")) {
      reply.payload.tool_activity = [...activity, { tool_id: "workflow.microbiome-handoff", status: "ok",
        execution_location: "prepared handoff", handoff: { page: "microbiome.html", label: "Open the microbiome page", storage_key: null, payload: null, records: 0, destination: "" } }];
    }
    persistChatHandoff();
  }
  renderTimeline();
}

// The chat runs the workflow itself. A page link appears only when the chat
// cannot: a link beside the Run button led people to a page that asked again.
function renderToolHandoff(parent, handoff, toolId) {
  if (toolId === AGENT_PLAN_TOOL_ID) {
    if (handoff?.kind === "agent_plan" && Array.isArray(handoff.steps)) renderAgentPlan(parent, handoff);
    return;
  }
  if (!safeAssistantPageHref(handoff?.page)) return;
  const fasta = handoff.payload?.fasta_text;
  const unconfirmed = handoff.run?.state === "submission_unknown";
  if (toolId === "workflow.microbiome-handoff" && handoff.page === "microbiome.html") {
    renderChatMicrobiomeWorkflow(parent, handoff);
    return;
  }
  if (toolId === "workflow.protein-handoff" && handoff.page === "protein.html" && fasta) {
    renderChatProteinWorkflow(parent, handoff);
    return;
  }
  if (toolId === "workflow.16s-handoff" && handoff.page === "16s.html" && fasta) {
    renderChat16sWorkflow(parent, handoff);
    if (fasta.length <= 10000 && !unconfirmed) return;
  }
  if (toolId === "workflow.phylo-handoff" && handoff.page === "phylo.html" && fasta) {
    renderChatPhyloWorkflow(parent, handoff);
    if (!unconfirmed) return;
  }
  renderHandoffPageLink(parent, handoff);
}

function renderHandoffPageLink(parent, handoff) {
  const href = safeAssistantPageHref(handoff?.page);
  if (!href) return;
  const row = el("div", "ra-tool-actions");
  const link = el("a", "ra-tool-action-link ra-tool-handoff-link", handoff.label || "Continue in workflow");
  link.href = href;
  const storageKeys = {
    "sbt-assistant-handoff-16s": "16s.html",
    "sbt-assistant-handoff-phylo": "phylo.html",
    "sbt-assistant-handoff-protein": "protein.html"
  };
  const expectedPage = storageKeys[handoff.storage_key];
  if (handoff.storage_key && expectedPage === href && handoff.payload
      && typeof handoff.payload.fasta_text === "string"
      && handoff.payload.fasta_text.length <= 65536) {
    link.addEventListener("click", (event) => {
      try {
        localStorage.setItem(handoff.storage_key, JSON.stringify({
          filename: String(handoff.payload.filename || "input.fasta").slice(0, 100),
          fasta_text: handoff.payload.fasta_text
        }));
      } catch {
        event.preventDefault();
        row.append(el("span", "ra-tool-error-code", "Browser storage is unavailable; copy the sequence into the workflow page instead."));
      }
    });
  }
  row.append(link);
  if (handoff.destination) row.append(el("span", "ra-tool-destination", "Destination: " + handoff.destination));
  parent.append(row);
}

function safeExternalHref(value) {
  return typeof value === "string" && /^https:\/\/[^\s"'<>]+$/i.test(value) ? value : "";
}

// Rich result cards for external scientific lookups. Every value is rendered
// from the genuine tool event; nothing is invented on the client.
function renderExternalResultCard(parent, card) {
  if (!card || typeof card !== "object") return;
  const root = el("div", "ra-result-card");
  if (Array.isArray(card.citations) && card.citations.length) {
    const list = el("ol", "ra-citation-list");
    for (const citation of card.citations.slice(0, 20)) {
      const li = el("li", "ra-citation");
      const href = safeExternalHref(citation.url);
      const title = citation.title || citation.id || "Untitled record";
      if (href) {
        const link = el("a", "ra-citation-title", title);
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        li.append(link);
      } else {
        li.append(el("span", "ra-citation-title", title));
      }
      const meta = [citation.authors, citation.journal, citation.year]
        .filter((value) => typeof value === "string" && value.trim()).join(" · ");
      if (meta) li.append(el("p", "ra-citation-meta", meta));
      const ids = [citation.pmid ? `PMID ${citation.pmid}` : "", citation.doi ? `DOI ${citation.doi}` : "",
        citation.pmcid || ""].filter(Boolean).join(" · ");
      if (ids) li.append(el("p", "ra-citation-ids", ids));
      list.append(li);
    }
    root.append(list);
    if (Number.isFinite(card.total_matches) && card.total_matches > card.citations.length) {
      root.append(el("p", "ra-card-note", `${card.citations.length} of ${card.total_matches} matches shown. Refine the query or raise the limit for more records.`));
    }
  }
  if (card.fields && typeof card.fields === "object" && !Array.isArray(card.fields)) {
    const list = el("dl", "ra-result-fields");
    let count = 0;
    for (const [key, value] of Object.entries(card.fields)) {
      if (count >= 10 || value === null || value === undefined) continue;
      const text = Array.isArray(value) ? value.join(", ") : String(value);
      if (!text.trim()) continue;
      list.append(el("dt", "", key.replace(/_/g, " ")));
      list.append(el("dd", "", text));
      count += 1;
    }
    if (count) root.append(list);
  }
  if (Array.isArray(card.entries) && card.entries.length) {
    const list = el("ul", "ra-result-entries");
    for (const entry of card.entries.slice(0, 30)) {
      const label = [entry.accession, entry.name, entry.type].filter((v) => typeof v === "string" && v).join(" · ");
      if (label) list.append(el("li", "", label));
    }
    if (list.childElementCount) root.append(list);
  }
  if (Array.isArray(card.summaries) && card.summaries.length) {
    const list = el("ul", "ra-result-entries");
    for (const record of card.summaries.slice(0, 20)) {
      const label = [record.title || record.scientific_name || record.accession || record.uid,
        record.journal || record.organism || record.rank, record.pubdate || record.year]
        .filter((v) => typeof v === "string" && v).join(" · ");
      if (label) list.append(el("li", "", label));
    }
    if (list.childElementCount) root.append(list);
  }
  if (Array.isArray(card.links) && card.links.length) {
    const row = el("div", "ra-tool-actions");
    for (const link of card.links.slice(0, 5)) {
      const href = safeExternalHref(link);
      if (!href) continue;
      let imageAllowed = false;
      try {
        const host = new URL(href).hostname.toLowerCase();
        imageAllowed = ["alphafold.ebi.ac.uk", "www.ebi.ac.uk", "www.ncbi.nlm.nih.gov", "europepmc.org", "pubmed.ncbi.nlm.nih.gov"].includes(host);
      } catch { imageAllowed = false; }
      const isImage = imageAllowed && /\.(?:png|jpe?g|webp|gif)(?:[?#]|$)/i.test(href);
      if (isImage) {
        const preview = el("img", "ra-artifact-preview");
        preview.src = href;
        preview.alt = "Retrieved scientific image";
        preview.loading = "lazy";
        preview.referrerPolicy = "no-referrer";
        root.append(preview);
      }
      const anchor = el("a", "ra-tool-action-link", isImage ? "Open image file" : card.kind === "structure" ? "Open structure file" : "Open source record");
      anchor.href = href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.referrerPolicy = "no-referrer";
      row.append(anchor);
    }
    if (row.childElementCount) root.append(row);
  }
  if (typeof card.note === "string" && card.note) root.append(el("p", "ra-card-note", card.note));
  if (typeof card.next_step === "string" && card.next_step) root.append(el("p", "ra-card-note", card.next_step));
  if (root.childElementCount) parent.append(root);
}

function renderToolActivity(parent, activity) {
  if (!Array.isArray(activity) || activity.length === 0) return;
  const entries = activity.filter((item) => item && typeof item === "object").slice(0, 24);
  if (!entries.length) return;
  const hasFailure = entries.some((item) => item.status !== "ok");
  const section = el("details", "ra-tool-activity");
  // Technical execution logs stay available but out of the main conversation.
  // Failures open automatically so important problems are never hidden.
  section.open = hasFailure;
  const label = hasFailure ? "Details · attention needed" : "Details";
  section.append(el("summary", "ra-tool-activity-title", label));
  const list = el("ul", "ra-tool-activity-list");
  const results = el("div", "ra-tool-results-list");

  for (const item of entries) {
    const toolId = typeof item.tool_id === "string" ? item.tool_id : "unknown tool";
    const ok = item.status === "ok";
    const li = el("li", ok ? "ra-tool-success" : "ra-tool-error");
    li.append(el("strong", "", toolId));
    const location = item.execution_location === "worker" ? "Worker"
      : item.execution_location === "external" ? "external service"
      : item.execution_location === "prepared handoff" ? "prepared handoff"
      : "reported location";
    li.append(el("span", "", ok ? `Completed · ${location}` : "Not completed"));
    if (!ok) {
      const detail = typeof item.error === "string" ? item.error : item.error?.message;
      if (typeof detail === "string" && detail) li.append(el("p", "", detail));
      if (typeof item.error?.code === "string") {
        li.append(el("p", "ra-tool-error-code", `Error code: ${item.error.code}`));
      }
    }
    list.append(li);

    // Keep useful scientific outputs and researcher actions visible even while
    // the implementation-level activity list is collapsed.
    if (ok) {
      const output = el("article", "ra-tool-result");
      if (typeof item.summary === "string" && item.summary.trim()) {
        output.append(el("p", "ra-tool-result-summary", item.summary));
      }
      if (item.result_card && typeof item.result_card === "object") {
        renderExternalResultCard(output, item.result_card);
      }
      const visualization = renderAssistantVisualization(item.visualization);
      if (visualization) output.append(visualization);
      if (Array.isArray(item.artifacts) && item.artifacts.length) {
        const downloads = el("div", "ra-tool-actions");
        for (const file of item.artifacts.slice(0, 5)) {
          const action = downloadAssistantArtifact(file, output);
          if (action) downloads.append(action);
        }
        if (downloads.childElementCount) output.append(downloads);
      }
      if (item.handoff) renderToolHandoff(output, item.handoff, toolId);
      renderToolLinks(output, (item.links ?? []).filter(link => link.href !== item.handoff?.page));
      if (output.childElementCount) results.append(output);
    }
  }

  if (list.childElementCount) section.append(list);
  if (section.childElementCount > 0) parent.append(section);
  if (results.childElementCount) {
    const resultSection = el("section", "ra-tool-results");
    resultSection.append(el("p", "ra-tool-results-title", "Results and files"), results);
    parent.append(resultSection);
  }
}
function renderTimeline() {
  dom.messages.replaceChildren();
  const conversation = activeConversation();
  dom.timelineNote.hidden = Boolean(conversation && conversation.messages.length);
  if (!conversation) {
    dom.timelineNote.textContent = "Select a conversation or start a new one.";
    return;
  }
  dom.timelineNote.textContent = "Choose a research action to begin.";
  for (const message of conversation.messages) {
    const li = el("li", `ra-message ${message.kind}`);
    li.append(el("p", "ra-message-label", labelFor(message)));
    if (message.kind === "brief") li.append(renderBrief(message.payload));
    else if (message.kind === "plan") li.append(renderPlan(message.payload));
    else if (message.kind === "interpret") li.append(renderInterpret(message.payload));
    else if (message.kind === "error") {
      li.append(el("p", "ra-message-body", message.payload.message ?? ""));
      if (message.payload.classification) {
        li.append(chip(message.payload.classification.label, message.payload.classification.tone));
      }
      renderMessageAttachments(li, message.payload.attachments);
      renderToolActivity(li, message.payload.tool_activity);
    } else if (message.kind === "chat") {
      const body = el("div", "ra-message-body ra-markdown-content");
      renderAssistantMarkdown(body, message.payload.text ?? "");
      li.append(body);
      renderToolActivity(li, message.payload.tool_activity);
    } else {
      li.append(el("p", "ra-message-body", message.payload.text ?? ""));
      renderMessageAttachments(li, message.payload.attachments);
    }
    dom.messages.append(li);
  }
}

// ------------------------------------------------ account scope / identity

function renderIdentityNote() {
  if (!dom.identityNote) return;
  dom.identityNote.textContent = state.accountScope
    ? "Your conversation history stays in this browser · no workspace required"
    : "Public chat · history stays in this browser · no account or workspace required";
}

function clearStateForScopeChange() {
  state.scopeGeneration += 1;
  // Clear prior account-owned references before rendering the next identity.
  // The remembered project remains in its account-specific scope bucket and
  // is revalidated against the next server-owned project list.
  state.projectId = null;
  state.context = null;
  state.projects = [];
  if (dom.picker) dom.picker.replaceChildren(option("", "Loading projects…"));
  if (dom.planDataset) dom.planDataset.replaceChildren(option("", "No dataset selected"));
  if (dom.name) dom.name.textContent = "No project selected";
  if (dom.description) dom.description.textContent = "Loading your account-scoped project context…";
  if (dom.meta) dom.meta.textContent = "Access: rechecking verified account";
  state.conversations = [];
  state.activeId = null;
  state.renamingId = null;
  state.deleteConfirmId = null;
  state.clearConfirm = false;
  state.search = "";
  if (dom.clear) dom.clear.textContent = "Clear all (browser-local)";
  if (dom.search) dom.search.value = "";
}

function applyScope(scope, mode = "unknown") {
  // "public" is the reserved anonymous browser bucket, not an account scope.
  // ACCOUNT_SCOPE permits six characters, so it must be excluded explicitly.
  const nextAccount = typeof scope === "string" && scope !== "public" && ACCOUNT_SCOPE.test(scope) ? scope : null;
  const nextStorage = nextAccount ?? ((mode === "anonymous" || mode === "unconfigured") ? "public" : null);
  // Private tool authorization is server-derived and is never inferred from
  // the public browser-history bucket or provider availability.
  state.userAuthorized = nextAccount !== null && mode === "human_session";
  if (nextAccount === state.accountScope && nextStorage === state.storageScope && mode === state.identityMode) {
    renderIdentityNote();
    void loadProviderStatus();
    return;
  }
  state.accountScope = nextAccount;
  state.storageScope = nextStorage;
  state.identityMode = mode;
  clearStateForScopeChange();
  if (nextStorage) {
    state.conversations = loadConversations();
    if (state.conversations.length) state.activeId = state.conversations[0].id;
  }
  renderConversations();
  renderTimeline();
  renderIdentityNote();
  void loadProviderStatus();
}

async function refreshIdentity() {
  let identity;
  try {
    const data = await api("/api/assistant/identity");
    const accountScope = typeof data?.account_scope === "string" && ACCOUNT_SCOPE.test(data.account_scope)
      ? data.account_scope : null;
    const mode = typeof data?.mode === "string" ? data.mode
      : (data?.authenticated === true ? "human_session" : "anonymous");
    // Anonymous conversations use a separate browser-only bucket. This is a
    // storage namespace, not an authenticated identity or tool permission.
    const storageScope = accountScope ?? "public";
    applyScope(storageScope, mode);
    state.userAuthorized = accountScope !== null && data?.authenticated === true;
    identity = { scope: accountScope, storageScope, mode,
      authenticated: data?.authenticated === true, notice: data?.notice ?? "" };
  } catch (error) {
    const mode = error?.status === 503 ? "unconfigured" : "anonymous";
    applyScope("public", mode);
    state.userAuthorized = false;
    identity = { scope: null, storageScope: "public", mode, authenticated: false, notice: "" };
  }
  // Re-check provider status against the server after identity re-resolution;
  // nothing is inferred from the identity result or any prior provider state.
  await loadProviderStatus();
  return identity;
}

// A 401 means the server did not accept this session for the requested data.
// Re-check identity; without a verified session, hide every conversation from
// view. The stored bucket is deliberately NOT deleted here so reloading after
// signing back in as the SAME account still recovers its browser-local data.
async function handleUnauthorized() {
  const identity = await refreshIdentity();
  if (!identity.scope) {
    state.conversations = [];
    state.activeId = null;
    state.scopeGeneration += 1;
    renderConversations();
    renderTimeline();
    renderIdentityNote();
  }
  // A 401 means the previous session was not accepted; drop any stale
  // authorization/provider view and re-check against the server.
  state.userAuthorized = Boolean(identity.scope) && identity.authenticated === true;
  await loadProviderStatus();
}

window.addEventListener("m718:account-change", (event) => {
  const detail = event.detail ?? {};
  if (detail.reason === "logout") {
    const oldKey = storageKeyFor(state.accountScope);
    if (oldKey) {
      try { localStorage.removeItem(oldKey); } catch { /* nothing persisted */ }
    }
    applyScope("public", "anonymous");
    state.userAuthorized = false;
  } else if (detail.reason === "login") {
    // Never trust a client-supplied identity; ask the server again.
    refreshIdentity();
  }
  // Login/logout changes provider eligibility; re-check server-side.
  void loadProviderStatus();
});

// Provider-relevant settings changes (this tab or another) re-check status.
window.addEventListener("m718:provider-change", () => { void loadProviderStatus(); });
window.addEventListener("storage", () => { void loadProviderStatus(); });

// ---------------------------------------------------------- projects / context

function setBusy(busy) {
  state.busy = busy;
  for (const control of [dom.draftPlan, dom.explainResult, dom.reloadContext,
    dom.reloadProjects, dom.newConversation, dom.clear, dom.picker, dom.search,
    dom.referencedExplain, dom.referencedAsk, dom.orchRun]) {
    control.disabled = busy;
  }
  // Conversation controls are re-rendered during a request, so they are also
  // gated in renderConversations(); this covers the currently rendered rows.
  for (const control of dom.list.querySelectorAll("button, input")) control.disabled = busy;
  for (const button of dom.suggested.querySelectorAll("button")) button.disabled = busy;
  // sendModel is re-derived, never forced permanently disabled/enabled.
  recomputeSendModel();
}

// Public chat is account-free. The provider-status probe is informational and
// must never disable the composer; the chat endpoint reports real failures.
function recomputeSendModel() {
  if (dom.stopModel) {
    dom.stopModel.hidden = state.busy !== true;
    dom.stopModel.disabled = state.busy !== true;
  }
  if (!dom.sendModel) return;
  const ready = state.busy !== true && state.preparingAttachments !== true
    && Boolean(dom.modelInput)
    && !dom.modelInput.disabled
    && (dom.modelInput.value.trim().length > 0 || state.pendingFiles.length > 0);
  dom.sendModel.disabled = !ready;
}

function renderProjectOptions() {
  dom.picker.replaceChildren(option("", "No project selected"));
  for (const project of state.projects) {
    dom.picker.append(option(project.id, `${project.name} (${project.id})`));
  }
  if (state.projectId) dom.picker.value = state.projectId;
}

async function loadProjects() {
  setBusy(true);
  clearError();
  try {
    const data = await api("/api/workspace/projects");
    state.projects = Array.isArray(data?.projects) ? data.projects : [];
    if (!state.projects.some((project) => project?.id === state.projectId)) state.projectId = null;
    renderProjectOptions();
    if (!state.projects.length) {
      dom.description.textContent = "No owned projects are available. Create one in the Research workspace first.";
    } else if (state.userAuthorized === true) {
      // Use only an account-scoped remembered project or an unambiguous active
      // project. Multiple active projects are never guessed.
      const preferred = state.projectId ?? readPreferredProjectId();
      const selected = chooseDefaultProject(state.projects, preferred);
      if (selected && selected.id !== state.projectId) await selectProject(selected.id);
    }
  } catch (error) {
    dom.picker.replaceChildren(option("", "Projects unavailable — sign in to load owned projects"));
    showError(`Projects could not be loaded: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

function applyDatasetOptions() {
  const datasets = Array.isArray(state.context?.datasets) ? state.context.datasets : [];
  const previous = dom.planDataset.value;
  dom.planDataset.replaceChildren(option("", "No dataset selected"));
  for (const dataset of datasets) {
    if (!dataset || typeof dataset.id !== "string") continue;
    const validation = String(dataset.validation_state ?? "unvalidated").toLowerCase();
    const bytes = dataset.fasta_text_present === true ? "bytes available" : "metadata only";
    dom.planDataset.append(option(dataset.id,
      `${dataset.filename ?? "Dataset"} · ${validation} · ${bytes}`));
  }
  const selected = chooseDefaultDataset(datasets, previous);
  dom.planDataset.value = selected?.id ?? "";
}

async function loadContext(projectId) {
  if (!projectId) {
    state.context = null;
    dom.name.textContent = "No project selected";
    dom.description.textContent = "Select an owned project to ground question briefs and plan proposals in real project metadata.";
    dom.meta.textContent = "Access: not determined · no context loaded";
    applyDatasetOptions();
    // Opening/relevant context changes re-check provider status server-side.
    await loadProviderStatus();
    return;
  }
  setBusy(true);
  clearError();
  try {
    const data = await api(`/api/assistant/context?project=${encodeURIComponent(projectId)}`);
    state.context = data;
    dom.name.textContent = data.project?.name ?? projectId;
    dom.description.textContent = data.project?.description || "No description recorded for this project.";
    dom.meta.textContent = `Access: ${data.access} · ${data.datasets?.length ?? 0} dataset(s) · `
      + `${data.runs?.length ?? 0} run(s) · provider: ${data.provider?.available ? "available" : "unavailable"}`;
    dom.status.textContent = `Provider ${data.provider?.available ? "available" : "unavailable (no enabled LLM provider)"}; `
      + `context loaded for ${data.project?.name ?? projectId}; no execution performed.`;
    applyDatasetOptions();
  } catch (error) {
    if (error.status === 401) await handleUnauthorized();
    state.context = null;
    const local = state.projects.find((project) => project.id === projectId);
    dom.name.textContent = local?.name ?? projectId;
    dom.description.textContent = local?.description || "Context could not be loaded.";
    dom.meta.textContent = `Context unavailable: ${error.message}`;
    applyDatasetOptions();
    showError(`Project context could not be loaded: ${error.message}`);
  } finally {
    setBusy(false);
    // Nothing is inferred from the context payload; re-check provider status.
    await loadProviderStatus();
  }
}

// Reload current context AND re-check provider status.
async function reloadContext() {
  await loadContext(state.projectId);
  await loadProviderStatus();
}

async function selectProject(projectId) {
  const next = typeof projectId === "string" && PROJECT_ID_PATTERN.test(projectId) ? projectId : null;
  state.projectId = next;
  writePreferredProjectId(next);
  if (dom.picker.value !== state.projectId) dom.picker.value = state.projectId ?? "";
  await loadContext(state.projectId);
}

// Provider status is a background hint, never an authorization gate for public chat.
let providerStatusSeq = 0;
let providerStatusInFlight = 0;
let providerStatusPromise = null;
let providerStatusCheckedAt = 0;
const PROVIDER_STATUS_TTL_MS = 60 * 1000;

function applyProviderStatus(data) {
  const view = classifyProviderStatus(data);
  state.providerStatusView = view;
  state.providerStatus = view.status;
  state.providerAvailable = view.available === true;
  state.providerNotice = view.notice ?? "";
  state.providerReason = view.reason ?? "";
  state.providerLoading = false;
  renderProviderStatus();
  recomputeSendModel();
}

function renderProviderStatus() {
  const providerLoading = state.providerLoading === true;
  const status = providerLoading
    ? PROVIDER_STATUS.LOADING
    : (state.providerStatus ?? PROVIDER_STATUS.UNAVAILABLE);
  const base = state.providerStatusView ?? {};
  const view = {
    ...base,
    status,
    available: !providerLoading && state.providerAvailable === true,
    reason: state.providerReason ?? base.reason ?? "",
    notice: state.providerNotice ?? base.notice ?? ""
  };
  const available = !providerLoading && status === PROVIDER_STATUS.AVAILABLE && state.providerAvailable === true;
  const help = providerLoading
    ? "Getting the assistant ready…"
    : providerHelpText(view);

  if (dom.chatState) {
    if (providerLoading) dom.chatState.textContent = "Checking…";
    else if (available) dom.chatState.textContent = "Ready";
    else dom.chatState.textContent = "Unavailable";
  }
  if (dom.banner) dom.banner.classList.toggle("available", available);
  if (dom.bannerTitle) {
    if (providerLoading) dom.bannerTitle.textContent = "Checking assistant…";
    else if (available) dom.bannerTitle.textContent = "Assistant ready";
    else dom.bannerTitle.textContent = "Assistant temporarily unavailable";
  }
  if (dom.bannerDetail) dom.bannerDetail.textContent = help;
  if (dom.badge) dom.badge.textContent = available ? "Assistant ready" : providerLoading ? "Checking…" : "Assistant unavailable";

  // Provider status never disables the account-free chat textarea.
  if (dom.modelInput && !dom.modelInput.disabled) {
    dom.modelInput.placeholder = "Ask anything...";
  }
  recomputeSendModel();
}

async function loadProviderStatus({ force = false } = {}) {
  if (providerStatusPromise) return providerStatusPromise;
  const fresh = state.providerStatusView !== null
    && Date.now() - providerStatusCheckedAt < PROVIDER_STATUS_TTL_MS;
  if (!force && fresh) return state.providerStatusView;

  const seq = ++providerStatusSeq;
  providerStatusInFlight += 1;
  state.providerLoading = state.providerStatusView === null;
  if (state.providerLoading) state.providerStatus = PROVIDER_STATUS.LOADING;
  try { renderProviderStatus(); recomputeSendModel(); } catch { /* render best-effort */ }

  const pending = (async () => {
    try {
      const data = await api("/api/assistant/status");
      if (seq === providerStatusSeq) applyProviderStatus(data);
      return state.providerStatusView;
    } catch {
      if (seq === providerStatusSeq) {
        try { applyProviderStatus(null); } catch {
          state.providerAvailable = false;
          state.providerStatus = PROVIDER_STATUS.UNAVAILABLE;
          state.providerLoading = false;
        }
      }
      return state.providerStatusView;
    } finally {
      providerStatusInFlight = Math.max(0, providerStatusInFlight - 1);
      providerStatusCheckedAt = Date.now();
      if (seq === providerStatusSeq) {
        state.providerLoading = providerStatusInFlight > 0 && state.providerStatusView === null;
        try { renderProviderStatus(); recomputeSendModel(); } catch { /* ignore render */ }
      }
    }
  })();
  providerStatusPromise = pending;
  try { return await pending; }
  finally { if (providerStatusPromise === pending) providerStatusPromise = null; }
}

// --------------------------------------------------------- M7.21 orchestration

const ORCH_DISABLED_TITLE = "Planning assistant unavailable.";
const ORCH_DISABLED_DETAIL = "The existing planner can still provide a structured starting point.";

async function loadOrchestrationStatus() {
  try {
    const data = await api("/api/assistant/orchestration/status");
    state.orchestrationAvailable = data.available === true;
    dom.orchChip.textContent = state.orchestrationAvailable
      ? "Planning ready" : "Unavailable";
    dom.orchBanner.classList.toggle("available", state.orchestrationAvailable);
    if (state.orchestrationAvailable) {
      dom.orchBannerTitle.textContent = "Planning guidance is ready.";
      dom.orchBannerDetail.textContent = "Review the proposed steps before starting a workflow.";
    } else {
      dom.orchBannerTitle.textContent = ORCH_DISABLED_TITLE;
      dom.orchBannerDetail.textContent = data.notice || ORCH_DISABLED_DETAIL;
    }
  } catch (error) {
    state.orchestrationAvailable = false;
    dom.orchChip.textContent = "Unavailable";
    dom.orchBannerTitle.textContent = ORCH_DISABLED_TITLE;
    dom.orchBannerDetail.textContent = "Planning guidance could not be loaded. Please try again.";
  }
}

function renderOrchestration(payload) {
  const disclosure = dom.orch.closest("details");
  if (disclosure) disclosure.open = true;
  dom.orchOutput.hidden = false;
  const generated = payload?.generated && typeof payload.generated === "object" ? payload.generated : null;
  const generatedCard = dom.orchGenerated.closest("article");
  dom.orchGenerated.replaceChildren();
  dom.orchApp.replaceChildren();
  // When no provider generated anything, display no generated explanation at all.
  if (generatedCard) generatedCard.hidden = !generated;
  if (generated) {
    dom.orchGenerated.append(el("p", "ra-message-body", generated.explanation ?? ""));
    if (generated.test_double === true) {
      dom.orchGenerated.append(chip(String(generated.label ?? "TEST DOUBLE — not a real AI model; offline fixture only"), "no"));
    }
    itemsBlock(dom.orchGenerated, "Dataset observations (unverified phrasing)", generated.dataset_observations);
    itemsBlock(dom.orchGenerated, "Clarifying questions from the model (unverified)", generated.clarifying_questions);
    itemsBlock(dom.orchGenerated, "Required inputs suggested by the model (unverified)", generated.required_inputs);
    itemsBlock(dom.orchGenerated, "Proposed steps (unverified rationale)", generated.proposed_steps,
      (step) => `${step.tool_id} — rationale: ${step.rationale ?? ""} · data required: ${step.data_required ?? "none stated"}`
        + ` · assumptions: ${(step.scientific_assumptions ?? []).join("; ") || "none stated"}`
        + ` · missing prerequisites: ${(step.missing_prerequisites ?? []).join("; ") || "none stated"}`
        + ` · expected outputs: ${(step.expected_outputs ?? []).join("; ") || "none stated"}`
        + ` · limitations: ${(step.limitations ?? []).join("; ") || "none stated"}`
        + ` (status: ${step.status ?? "proposed"}; executable: ${step.executable === true})`);
    itemsBlock(dom.orchGenerated, "Tool recommendations (unverified)", generated.tool_recommendations,
      (item) => `${item.tool_id}: ${item.why ?? ""}${item.external_egress ? " — external egress, separate consent required" : ""}`);
    itemsBlock(dom.orchGenerated, "Evidence notes supplied by the model (unverified)", generated.sources_evidence,
      (item) => `${item.ref}: ${item.note ?? ""}`);
    itemsBlock(dom.orchGenerated, "Limitations (unverified phrasing)", generated.limitations);
    itemsBlock(dom.orchGenerated, "Expected outputs (unverified phrasing)", generated.expected_outputs);
    dom.orchGenerated.append(el("p", "ra-card-note", generated.notice ?? ""));
  }

  const app = payload?.app_state ?? {};
  const plan = app.plan ?? {};
  const context = app.context ?? {};
  const execution = app.execution ?? {};
  dom.orchApp.append(el("p", "ra-message-body",
    `Plan status: ${plan.status ?? "unavailable"} · question kind: ${plan.question_kind ?? "unknown"} · catalog: ${app.catalog_version ?? "unknown"}`));
  dom.orchApp.append(el("p", "ra-card-note", execution.notice ?? "Nothing was submitted, approved or executed."));
  itemsBlock(dom.orchApp, "Context sources (owner-scoped server APIs)", app.context_sources);
  fieldBlock(dom.orchApp, "Project metadata considered", [
    ["project.id", context.project?.id], ["project.name", context.project?.name],
    ["project.status", context.project?.status], ["dataset_count", context.project?.dataset_count],
    ["run_count", context.project?.run_count], ["scientific_objective", context.project?.scientific_objective]
  ].filter((entry) => entry[1] !== undefined && entry[1] !== null && entry[1] !== "")
    .map(([field, value]) => ({ field, value })));
  itemsBlock(dom.orchApp, "Datasets considered", context.datasets,
    (item) => `${item.id} · ${item.filename ?? ""} · ${item.file_format ?? ""} · ${item.validation_state ?? ""}`);
  itemsBlock(dom.orchApp, "Runs considered", context.runs,
    (item) => `${item.id} · ${item.state ?? ""} · ${item.workflow_id ?? ""}`);
  itemsBlock(dom.orchApp, "Bounded stored-result observations", context.result_observations);
  if (context.result_context_note) dom.orchApp.append(el("p", "ra-card-note", context.result_context_note));

  dom.orchApp.append(el("p", "ra-card-note",
    "Server and catalog facts only. Model-authored rationale, assumptions and evidence notes appear in the unverified card."));
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  if (steps.length) {
    dom.orchApp.append(el("h4", "ra-section-title", "Catalog-checked steps (never auto-executed)"));
    for (const step of steps) {
      const box = el("div", "ra-step");
      const head = el("div", "ra-step-head");
      head.append(el("code", "", step.tool_id));
      head.append(chip(`status: ${step.status}`, step.status === "proposed" ? "yes" : "no"));
      head.append(chip(`catalog availability: ${step.catalog_availability ?? "unavailable"}`, "no"));
      head.append(chip("executable: false", "no"));
      if (step.consent_required) head.append(chip("separate consent required", "no"));
      box.append(head);
      box.append(el("p", "ra-mono", `catalog-checked params: ${JSON.stringify(step.params ?? {})}`));
      itemsBlock(box, "Missing prerequisites (computed from schemas)", step.missing_prerequisites);
      itemsBlock(box, "Catalog-declared expected outputs", step.expected_outputs);
      itemsBlock(box, "Catalog-declared dependencies", step.dependencies);
      itemsBlock(box, "Catalog limitations", step.limitations);
      dom.orchApp.append(box);
    }
  } else {
    dom.orchApp.append(el("p", "ra-card-note",
      "No executable step was proposed. Clarify the question or supply the missing inputs."));
  }
  itemsBlock(dom.orchApp, "Required inputs", plan.required_inputs);
  itemsBlock(dom.orchApp, "Limitations", plan.limitations);
  const validation = app.validation ?? {};
  dom.orchApp.append(el("p", "ra-mono", `validation: ${JSON.stringify({
    valid: validation.valid, rejected_tools: (validation.rejected_tools ?? []).length,
    rejected_params: (validation.rejected_params ?? []).length,
    rejected_sources: (validation.rejected_sources ?? []).length
  })}`));
  itemsBlock(dom.orchApp, "Rejected tool proposals", validation.rejected_tools,
    (item) => `${item.tool_id}: ${item.reason}`);

  const row = el("p", "ra-studio-link");
  const savedApproval = payload?.approval ?? null;
  const planId = typeof savedApproval?.plan_id === "string" ? savedApproval.plan_id : "";
  const approvalReady = savedApproval?.available === true && /^plan_[0-9a-f]{16}$/.test(planId);
  const approval = el("a", "", approvalReady ? "Review saved plan in AI Workspace" : "Open AI Workspace");
  approval.href = approvalReady
    ? `ai.html?plan_id=${encodeURIComponent(planId)}#plan-panel`
    : "ai.html";
  row.append(approval);
  const handoffNote = approvalReady
    ? " — the owner-scoped plan is saved but no job or consent was created. Review the exact plan and approve it explicitly in AI Workspace."
    : ` — ${savedApproval?.message || "No approval-ready plan was saved for this dataset."}`;
  row.append(document.createTextNode(handoffNote + " This page never submits, approves or grants consent."));
  dom.orchApp.append(row);
}

async function runOrchestration({ automatic = false } = {}) {
  let identityChecked = false;
  if (automatic) {
    const identity = await refreshIdentity();
    identityChecked = true;
    if (!identity?.authenticated || !identity?.scope || state.userAuthorized !== true) {
      showError("Sign in with a verified researcher account before using automatic project planning.");
      return;
    }
    if (!state.projects.length) await loadProjects();
    const selectedProject = chooseDefaultProject(
      state.projects,
      state.projectId ?? readPreferredProjectId()
    );
    if (!selectedProject) {
      showError("Choose a project first. Automatic selection is paused because this account has multiple possible projects.");
      dom.picker.focus();
      return;
    }
    if (selectedProject.id !== state.projectId || state.context?.project?.id !== selectedProject.id) {
      await selectProject(selectedProject.id);
    }
    const selectedDataset = chooseDefaultDataset(
      state.context?.datasets ?? [],
      dom.planDataset.value
    );
    dom.planDataset.value = selectedDataset?.id ?? "";
    dom.orchQuestion.value = buildAutomaticPlanQuestion({
      project: state.context?.project ?? selectedProject,
      dataset: selectedDataset
    });
  }
  const question = dom.orchQuestion.value.trim();
  if (!question) { showError("Enter a question for structured orchestration."); return; }
  if (!state.projectId) { showError("Select an owned project before requesting a structured plan."); return; }
  if (!identityChecked) await refreshIdentity();
  const generation = state.scopeGeneration;
  setBusy(true);
  clearError();
  try {
    const body = { question, project: state.projectId };
    const dataset = dom.planDataset.value.trim();
    if (dataset) body.dataset = dataset;
    const run = dom.runId.value.trim();
    if (RUN_ID.test(run)) body.result_run = run;
    const response = await fetch("/api/assistant/orchestration/reason", {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body)
    });
    let payload = null;
    try { payload = await response.json(); } catch { /* no JSON body */ }
    if (generation !== state.scopeGeneration) return;
    if (!response.ok && !payload?.app_state) {
      throw new Error(payload?.error || `Request failed (${response.status}).`);
    }
    renderOrchestration(payload);
    if (!response.ok) showError(payload?.error || `Request failed (${response.status}).`);
  } catch (error) {
    if (error.status === 401) await handleUnauthorized();
    showError(`Structured orchestration failed: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

// -------------------------------------------------------- deterministic actions

async function understandQuestion(question) {
  if (!question) { showError("Enter a question before requesting a brief."); return; }
  await refreshIdentity();
  const generation = state.scopeGeneration;
  setBusy(true);
  clearError();
  appendEntry("user", { text: question });
  try {
    const body = { question };
    if (state.projectId) body.project = state.projectId;
    const data = await api("/api/assistant/questions", { method: "POST", body });
    if (generation !== state.scopeGeneration) return;
    appendEntry("brief", { ...data, question });
  } catch (error) {
    if (error.status === 401) await handleUnauthorized();
    showError(`Question brief failed: ${error.message}`);
    if (generation !== state.scopeGeneration) return;
    appendEntry("error", { message: `Question brief failed: ${error.message}` });
  } finally {
    setBusy(false);
  }
}

async function draftPlan() {
  const typed = dom.planQuestion.value.trim();
  const question = typed || lastUserQuestion();
  if (!question) { showError("Enter a question to plan, or choose a suggested action first."); return; }
  if (!state.projectId) { showError("Select an owned project before drafting a plan."); return; }
  await refreshIdentity();
  const generation = state.scopeGeneration;
  setBusy(true);
  clearError();
  appendEntry("user", { text: `Draft a plan for: ${question}` });
  try {
    const body = { question, project: state.projectId };
    const dataset = dom.planDataset.value.trim();
    if (dataset) body.dataset = dataset;
    const run = dom.runId.value.trim();
    if (RUN_ID.test(run)) body.result_run = run;
    const data = await api("/api/assistant/plans", { method: "POST", body });
    if (generation !== state.scopeGeneration) return;
    appendEntry("plan", data);
  } catch (error) {
    if (error.status === 401) await handleUnauthorized();
    showError(`Plan proposal failed: ${error.message}`);
    if (generation !== state.scopeGeneration) return;
    appendEntry("error", { message: `Plan proposal failed: ${error.message}` });
  } finally {
    setBusy(false);
  }
}

async function explainResult(runIdOverride) {
  const runId = String(runIdOverride ?? dom.runId.value ?? "").trim();
  if (!RUN_ID.test(runId)) {
    showError("Enter a valid stored run id (job_<16 hex> for microbiome or run_<16 hex> for a phylogenetics workspace run).");
    return;
  }
  await refreshIdentity();
  const generation = state.scopeGeneration;
  setBusy(true);
  clearError();
  dom.runId.value = runId;
  state.runId = runId;
  applyRunBadge(null);
  appendEntry("user", { text: `Explain stored result ${runId}` });
  try {
    const body = { run_id: runId };
    const question = dom.planQuestion.value.trim();
    if (question) body.question = question;
    const data = await api("/api/assistant/interpret", { method: "POST", body });
    if (generation !== state.scopeGeneration) return;
    const classification = classifyInterpret({ ok: true, httpStatus: 200, payload: data });
    applyRunBadge(classification);
    appendEntry("interpret", { ...data, access_classification: classification });
  } catch (error) {
    if (error.status === 401) await handleUnauthorized();
    const classification = classifyInterpret({ ok: false, httpStatus: error.status, code: error.code });
    applyRunBadge(classification); // denied/unavailable results never get a badge
    showError(`Stored-result interpretation failed (${classification.label}): ${error.message}`);
    if (generation !== state.scopeGeneration) return;
    appendEntry("error", {
      message: `Stored-result interpretation failed (${classification.label}): ${error.message}`,
      classification
    });
  } finally {
    setBusy(false);
  }
}

function chatHistoryForRequest() {
  const conversation = activeConversation();
  if (!conversation) return [];
  return conversation.messages
    .filter((entry) => entry && (
      entry.kind === "user" ||
      (entry.kind === "chat" && entry.payload?.provider_response === true)
    ))
    .map((entry) => ({
      role: entry.kind === "user" ? "user" : "assistant",
      content: typeof entry.payload?.text === "string" ? entry.payload.text.slice(0, 12000) : ""
    }))
    .filter((entry) => entry.content)
    .slice(-20);
}

function chatProjectContextForRequest() {
  const selectedDataset = String(dom.planDataset?.value ?? "").trim();
  if (/^ds_[0-9a-f]{16}$/.test(selectedDataset)) return selectedDataset;
  const selectedProject = String(state.projectId ?? "").trim();
  return /^proj_[0-9a-f]{16}$/.test(selectedProject) ? selectedProject : null;
}

// Only reachable when /api/assistant/status reports a real provider. Supported
// requests carry bounded conversation history + owner-scoped project metadata.
// The Worker returns explicit tool events; they are displayed and retained
// with the answer so users can distinguish an actual computation from prose.
async function sendToModel(message, options = {}) {
  if (!message || state.busy) return;
  const history = chatHistoryForRequest();
  const projectContext = chatProjectContextForRequest();
  const displayText = typeof options.displayText === "string" ? options.displayText : message;
  const attachmentMetadata = Array.isArray(options.attachments) ? options.attachments : [];
  appendEntry("user", { text: displayText, attachments: attachmentMetadata });
  const conversationId = activeConversation()?.id ?? null;

  const li = el("li", "ra-message chat");
  li.append(el("p", "ra-message-label", "Assistant"));
  const typingNode = el("p", "ra-typing-indicator", "Thinking");
  typingNode.setAttribute("role", "status");
  typingNode.setAttribute("aria-live", "polite");
  const textNode = el("div", "ra-message-body ra-markdown-content");
  const activityRoot = el("div", "ra-tool-activity-live");
  li.setAttribute("aria-busy", "true");
  li.append(typingNode, textNode, activityRoot);
  dom.messages.append(li);
  dom.timelineNote.hidden = true;

  let received = false;
  let providerMeta = null;
  let streamError = "";
  const toolActivity = [];
  const controller = new AbortController();
  state.abortController = controller;
  setBusy(true);
  if (dom.chatState) dom.chatState.textContent = "Sending…";
  recomputeSendModel();

  const renderLiveActivity = () => {
    activityRoot.replaceChildren();
    renderToolActivity(activityRoot, toolActivity);
  };

  try {
    const body = { message, history, stream: true };
    const images = Array.isArray(options.images) ? options.images : [];
    if (images.length) body.image_attachments = images;
    if (conversationId) body.conversation_id = conversationId;
    if (projectContext) body.project_context = projectContext;
    const response = await fetch("/api/assistant/chat", {
      method: "POST", credentials: "same-origin", signal: controller.signal,
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body)
    });
    if (!response.ok || !response.body) {
      let detail = "";
      try {
        const payload = await response.json();
        detail = typeof payload?.error === "string" ? payload.error : "";
      } catch { /* no JSON error body */ }
      throw new Error(detail || `provider chat unavailable (${response.status})`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let doneMarkerReceived = false;
    const handleFrame = (frame) => {
      const kind = /^event:\s*(.+)$/m.exec(frame)?.[1] ?? "message";
      const raw = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
      if (!raw) return;
      const parsed = parseAssistantSsePayload(raw, kind);
      if (parsed.type === "done") {
        doneMarkerReceived = true;
      } else if (parsed.type === "error") {
        streamError = parsed.message || "The model provider returned an error.";
      } else if (parsed.type === "meta") {
        providerMeta = parsed.meta ?? null;
      } else if (parsed.type === "tool" && parsed.tool) {
        toolActivity.push(parsed.tool);
        renderLiveActivity();
      } else if (parsed.type === "text" && parsed.text) {
        if (!received) typingNode.remove();
        received = true;
        textNode.dataset.markdown = (textNode.dataset.markdown || "") + parsed.text;
        renderAssistantMarkdown(textNode, textNode.dataset.markdown);
      }
      // Unknown JSON, malformed frames, usage and finish metadata never enter chat.
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        handleFrame(frame);
        if (streamError || doneMarkerReceived) break;
      }
      if (streamError || doneMarkerReceived) {
        try { await reader.cancel(); } catch { /* stream already closed */ }
        break;
      }
    }
    buffer += decoder.decode();
    if (!streamError && !doneMarkerReceived && buffer.trim()) handleFrame(buffer);

    if (streamError) {
      const errorMessage = "The assistant could not complete that response. Please try again.";
      appendEntry("error", { message: errorMessage, tool_activity: toolActivity });
    } else if (!received) {
      appendEntry("error", {
        message: "The assistant did not return a response. Please try again.",
        tool_activity: toolActivity
      });
    } else {
      appendEntry("chat", {
        text: textNode.dataset.markdown || "",
        provider_response: true,
        attachments: attachmentMetadata,
        provider: providerMeta?.provider || "ninerouter",
        model: providerMeta?.model || null,
        evidence_status: providerMeta?.evidence_status || "unverified",
        tool_activity: toolActivity
      });
    }
  } catch (error) {
    if (error?.name === "AbortError" || controller.signal.aborted) {
      if (received) {
        appendEntry("chat", {
          text: textNode.dataset.markdown || "",
          provider_response: true,
          attachments: attachmentMetadata,
          provider: providerMeta?.provider || "ninerouter",
          model: providerMeta?.model || null,
          evidence_status: providerMeta?.evidence_status || "unverified",
          tool_activity: toolActivity
        });
      } else {
        appendEntry("error", {
          message: "The request was stopped before a response arrived.",
          tool_activity: toolActivity
        });
      }
    } else {
      appendEntry("error", {
        message: "The assistant could not complete that response. Please try again.",
        tool_activity: toolActivity
      });
    }
  } finally {
    if (state.abortController === controller) state.abortController = null;
    typingNode.remove();
    li.setAttribute("aria-busy", "false");
    setBusy(false);
    // Force a fresh status render so the composer chip leaves "Sending…"
    // even when the cached provider status is still within its TTL.
    await loadProviderStatus({ force: true });
    recomputeSendModel();
  }
}

// ------------------------------------------------- URL-referenced result panel

// A URL can only prepare a reference. It never triggers a POST: the researcher
// must press an explicit button, and the server still enforces auth/ownership.
function prepareReferencedRun(runId) {
  state.referencedRunId = runId;
  dom.referenced.hidden = false;
  dom.referencedId.textContent = runId;
  dom.referencedNote.textContent = "Prepared from the URL only. No request has been made.";
  dom.referencedExplain.hidden = false;
  dom.referencedExplain.disabled = false;
  dom.runId.value = runId;
}

function showInvalidReference(raw) {
  state.referencedRunId = null;
  dom.referenced.hidden = false;
  dom.referencedId.textContent = String(raw || "(empty)");
  dom.referencedNote.textContent = "Referenced result ignored: invalid run id. Expected job_<16 hex>. "
    + "No request was made. Extra URL parameters are never used for access.";
  dom.referencedExplain.hidden = true;
}

function focusAsk() {
  const disclosure = dom.ask.closest("details");
  if (disclosure) disclosure.open = true;
  dom.ask.scrollIntoView({ block: "center" });
  try { dom.ask.focus({ preventScroll: true }); } catch { dom.ask.focus(); }
  const target = state.referencedRunId ? dom.runId : dom.planQuestion;
  try { target.focus({ preventScroll: true }); } catch { target.focus(); }
}

// --------------------------------------------------------------- initialisation

function wireControls() {
  dom.newConversation.addEventListener("click", () => newConversation());
  dom.clear.addEventListener("click", () => {
    if (!state.clearConfirm) {
      state.clearConfirm = true;
      dom.clear.textContent = "Confirm clear all (browser-local)";
      return;
    }
    state.conversations = [];
    state.activeId = null;
    state.clearConfirm = false;
    dom.clear.textContent = "Clear all (browser-local)";
    persistConversations();
    renderConversations();
    renderTimeline();
  });
  dom.search.addEventListener("input", () => { state.search = dom.search.value; renderConversations(); });
  dom.sidebarToggle.addEventListener("click", () => {
    const open = dom.sidebarToggle.getAttribute("aria-expanded") !== "true";
    dom.sidebarToggle.setAttribute("aria-expanded", String(open));
    dom.shell.dataset.sidebarOpen = String(open);
  });
  dom.picker.addEventListener("change", () => { selectProject(dom.picker.value); });
  dom.reloadProjects.addEventListener("click", () => { loadProjects(); });
  dom.reloadContext.addEventListener("click", () => { void reloadContext(); });
  dom.draftPlan.addEventListener("click", () => { draftPlan(); });
  dom.explainResult.addEventListener("click", () => { explainResult(); });
  dom.referencedExplain.addEventListener("click", () => { explainResult(state.referencedRunId); });
  dom.referencedAsk.addEventListener("click", () => {
    if (state.referencedRunId) dom.runId.value = state.referencedRunId;
    focusAsk(); // prepare only; never submit a question or interpretation
  });
  for (const button of dom.suggested.querySelectorAll("button")) {
    button.addEventListener("click", () => {
      const action = button.dataset.action;
      if (action === "chat") {
        const question = button.dataset.question ?? "";
        if (question) {
          // A starter action should visibly prepare the composer first. Sending
          // remains the user's choice and still reports provider outages honestly.
          dom.modelInput.value = question;
          dom.modelInput.dispatchEvent(new Event("input", { bubbles: true }));
          dom.modelInput.focus();
        }
      } else if (action === "understand") understandQuestion(button.dataset.question ?? "");
      else if (action === "interpret") {
        // A stored result must be supplied explicitly; the shortcut opens the
        // run-reference field instead of firing an invalid interpretation.
        const disclosure = dom.ask.closest("details");
        if (disclosure) disclosure.open = true;
        dom.runId.focus();
      }
    });
  }
  dom.composer.addEventListener("submit", async (event) => {
    event.preventDefault();
    const displayText = dom.modelInput.value.trim();
    if (!displayText && !state.pendingFiles.length) return;
    let baseText = displayText || "Please inspect the attached files and summarize what can be established from them.";
    let prepared = { images: [], metadata: [], warnings: [], promptText: "", hasFasta: false };
    let microbiomeFiles = null;
    if (state.pendingFiles.length) {
      state.preparingAttachments = true;
      recomputeSendModel();
      try {
        const files = state.pendingFiles.map((entry) => entry.file);
        prepared = await prepareAssistantAttachments(files);
        const found = await readMicrobiomeFiles(files);
        if (found.reads || found.barcodes || found.metadata) {
          microbiomeFiles = { ...state.microbiomeInputs.get(state.activeId), ...found };
          const missing = missingMicrobiomeFiles(microbiomeFiles);
          prepared.promptText += missing.length
            ? "\n\nAPP NOTE: for a community sequencing run the app still needs: " + missing.join(", ") + ". They can be attached here."
            : "\n\nAPP NOTE: the app holds a complete input set for a community sequencing run and shows a Run analysis button under your reply. One click runs every step here. Do not send the researcher to another page.";
        }
      } catch (error) {
        state.preparingAttachments = false;
        recomputeSendModel();
        showError("Attachment processing failed: " + (error?.message || "The selected file could not be read."));
        return;
      }
    }
    if (!displayText && prepared.hasFasta) {
      if (prepared.fastaType === "dna") {
        baseText = "Validate this DNA FASTA and calculate its sequence statistics, then summarize any other supported attachments.";
      } else if (prepared.fastaType === "protein") {
        baseText = "Validate this protein FASTA and summarize the parsed records, then summarize any other supported attachments.";
      } else {
        baseText = "The attached FASTA files may contain mixed or invalid sequence alphabets. Explain this limitation and do not infer validation results.";
      }
    }
    const modelMessage = baseText + prepared.promptText;
    if (modelMessage.length > 250000) {
      state.preparingAttachments = false;
      recomputeSendModel();
      showError("The message and extracted files exceed the 250,000-character chat limit. Remove a file or shorten the message.");
      return;
    }
    if (prepared.warnings.length && dom.composerHelp) dom.composerHelp.textContent = prepared.warnings.join(" ");
    state.preparingAttachments = false;
    dom.modelInput.value = "";
    recomputeSendModel();
    await sendToModel(modelMessage, {
      displayText: displayText || "Please inspect the attached files.",
      attachments: prepared.metadata,
      images: prepared.images
    });
    if (microbiomeFiles) attachMicrobiomeRun(microbiomeFiles);
    clearQueuedFiles();
    if (dom.sequenceFile) dom.sequenceFile.value = "";
  });
  dom.modelInput.addEventListener("input", () => { recomputeSendModel(); });
  dom.stopModel?.addEventListener("click", () => {
    if (state.abortController) state.abortController.abort();
  });
  dom.sequenceFile?.addEventListener("change", () => {
    queueAssistantFiles(dom.sequenceFile.files);
    dom.sequenceFile.value = "";
  });
  if (dom.composer) {
    dom.composer.addEventListener("dragover", (event) => {
      event.preventDefault();
      dom.composer.classList.add("ra-drop-active");
    });
    dom.composer.addEventListener("dragleave", (event) => {
      if (!dom.composer.contains(event.relatedTarget)) dom.composer.classList.remove("ra-drop-active");
    });
    dom.composer.addEventListener("drop", (event) => {
      event.preventDefault();
      dom.composer.classList.remove("ra-drop-active");
      queueAssistantFiles(event.dataTransfer?.files);
    });
  }
  dom.orchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    runOrchestration();
  });
}

async function init() {
  const params = new URL(window.location.href).searchParams;
  wireControls();
  scheduleFollowing();
  void loadToolLibrary();
  // Account scope comes only from the server. Until it resolves, no stored
  // conversations from any previous browser user may be displayed.
  await refreshIdentity();
  const requestedConversation = params.get("conversation");
  if (requestedConversation && state.conversations.some((item) => item.id === requestedConversation)) {
    state.activeId = requestedConversation;
  } else if (requestedConversation && CONVERSATION_ID.test(requestedConversation) && state.accountScope) {
    newConversation(requestedConversation);
  } else if (state.conversations.length) {
    state.activeId = state.conversations[0].id;
  }
  renderConversations();
  renderTimeline();
  loadProviderStatus();
  renderQueuedFiles();
  // Project orchestration remains an optional advanced capability and is not
  // initialized as part of the public chat path.
  // Project/workspace selection is optional and not part of the public chat path.
  if (window.location.hash === "#ask" || params.has("ask")) focusAsk();
}

init();
