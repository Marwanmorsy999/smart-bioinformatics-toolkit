/* M7.18 research assistant controller.
 *
 * Honesty contract: every project fact comes from /api/assistant/context,
 * every result fact from /api/assistant/interpret (which reads the genuine
 * stored result), and every plan is an unsubmitted proposal. No model text is
 * produced here; the AI chat composer is disabled unless /api/assistant/status
 * reports a genuinely available provider. Conversations live in localStorage
 * only and are labelled as browser-local everywhere they are shown.
 */

const STORAGE_KEY = "m718.researchAssistant.conversations.v1";
const MESSAGE_KINDS = new Set(["user", "brief", "plan", "interpret", "error", "chat"]);
const CONVERSATION_ID = /^conv_[A-Za-z0-9_-]{1,80}$/;
const RUN_ID = /^(job|run)_[0-9a-f]{16}$/;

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
  modelState: byId("ra-chat-state"),
  sendModel: byId("ra-send-model")
};

const state = {
  conversations: [],
  activeId: null,
  projects: [],
  projectId: null,
  context: null,
  runId: null,
  providerAvailable: false,
  busy: false,
  renamingId: null,
  deleteConfirmId: null,
  clearConfirm: false,
  search: ""
};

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
    throw new Error(message);
  }
  return payload;
}

// ------------------------------------------------- browser-local conversations

function normalizeConversation(value) {
  if (!value || typeof value !== "object" || typeof value.id !== "string") return null;
  if (!Array.isArray(value.messages)) return null;
  const messages = value.messages
    .filter((item) => item && MESSAGE_KINDS.has(item.kind) && item.payload && typeof item.payload === "object")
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

function loadConversations() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeConversation).filter(Boolean);
  } catch {
    return [];
  }
}

function persistConversations() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.conversations));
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
      const save = el("button", "primary-button small-button", "Save");
      save.type = "button";
      save.addEventListener("click", () => {
        const title = input.value.trim().slice(0, 120);
        if (title) conversation.title = title;
        state.renamingId = null;
        conversation.updated_at = new Date().toISOString();
        persistConversations();
        renderConversations();
      });
      const cancel = el("button", "quiet-button", "Cancel");
      cancel.type = "button";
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
    select.append(el("span", "", conversation.title));
    select.append(el("span", "ra-conversation-meta",
      `${conversation.messages.length} message(s) · browser-local`));
    select.addEventListener("click", () => activateConversation(conversation.id));

    const tools = el("div", "ra-conversation-tools");
    const rename = el("button", "", "Rename");
    rename.type = "button";
    rename.setAttribute("aria-label", `Rename conversation ${conversation.title}`);
    rename.addEventListener("click", () => { state.renamingId = conversation.id; renderConversations(); });
    const remove = el("button",
      state.deleteConfirmId === conversation.id ? "confirm-delete" : "",
      state.deleteConfirmId === conversation.id ? "Confirm delete" : "Delete");
    remove.type = "button";
    remove.setAttribute("aria-label", `Delete conversation ${conversation.title}`);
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

function renderInterpret(payload) {
  const { root, body } = card("Stored result interpretation",
    chip(`public/reference stored result · not project-owned · status: ${payload.status ?? "unknown"}`, "yes"));
  body.append(el("p", "ra-message-body", payload.answer_scope ?? ""));
  itemsBlock(body, "Observations", payload.observations);
  const findings = Array.isArray(payload.statistical_findings) ? payload.statistical_findings : [];
  body.append(el("h4", "ra-section-title", "Statistical findings"));
  body.append(el("p", "ra-card-note", findings.length
    ? findings.join("; ")
    : "None computed. No p-value or test result was reported; no test was run by this interpretation."));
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
    const link = el("a", "", "Open result in Results Studio");
    link.href = `microbiome-studio.html?run_id=${encodeURIComponent(payload.run_id)}`;
    row.append(link);
    row.append(document.createTextNode(" (M7.17 branch page — this link may be unavailable on this branch)."));
    body.append(row);
  }
  return root;
}

function renderTimeline() {
  dom.messages.replaceChildren();
  const conversation = activeConversation();
  dom.timelineNote.hidden = Boolean(conversation && conversation.messages.length);
  if (!conversation) {
    dom.timelineNote.textContent = "No conversation selected. Create one in the sidebar or choose a suggested action.";
    return;
  }
  dom.timelineNote.textContent = "No messages yet. Choose a suggested action below to start a deterministic brief.";
  for (const message of conversation.messages) {
    const li = el("li", `ra-message ${message.kind}`);
    const label = {
      user: "Researcher", brief: "Question brief · deterministic", plan: "Plan proposal · deterministic",
      interpret: "Public/reference stored result · deterministic", error: "Error", chat: "Model response · real provider"
    }[message.kind] ?? "Message";
    li.append(el("p", "ra-message-label", label));
    if (message.kind === "brief") li.append(renderBrief(message.payload));
    else if (message.kind === "plan") li.append(renderPlan(message.payload));
    else if (message.kind === "interpret") li.append(renderInterpret(message.payload));
    else if (message.kind === "error") li.append(el("p", "ra-message-body", message.payload.message ?? ""));
    else li.append(el("p", "ra-message-body", message.payload.text ?? ""));
    dom.messages.append(li);
  }
}

// ---------------------------------------------------------- projects / context

function setBusy(busy) {
  state.busy = busy;
  for (const control of [dom.draftPlan, dom.explainResult, dom.reloadContext,
    dom.reloadProjects, dom.newConversation, dom.clear, dom.picker, dom.search]) {
    control.disabled = busy;
  }
  // Conversation controls are re-rendered during a request, so they are also
  // gated in renderConversations(); this covers the currently rendered rows.
  for (const control of dom.list.querySelectorAll("button, input")) control.disabled = busy;
  for (const button of dom.suggested.querySelectorAll("button")) button.disabled = busy;
  if (state.providerAvailable) {
    dom.sendModel.disabled = busy || !dom.modelInput.value.trim();
  }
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
    renderProjectOptions();
    if (!state.projects.length) {
      dom.description.textContent = "No owned projects are available. Create one in the Research workspace first.";
    }
  } catch (error) {
    dom.picker.replaceChildren(option("", "Projects unavailable — sign in to load owned projects"));
    showError(`Projects could not be loaded: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

function applyDatasetOptions() {
  dom.planDataset.replaceChildren(option("", "No dataset selected"));
  for (const dataset of state.context?.datasets ?? []) {
    dom.planDataset.append(option(dataset.id, `${dataset.filename} (${dataset.id})`));
  }
}

async function loadContext(projectId) {
  if (!projectId) {
    state.context = null;
    dom.name.textContent = "No project selected";
    dom.description.textContent = "Select an owned project to ground question briefs and plan proposals in real project metadata.";
    dom.meta.textContent = "Access: not determined · no context loaded";
    applyDatasetOptions();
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
    state.context = null;
    const local = state.projects.find((project) => project.id === projectId);
    dom.name.textContent = local?.name ?? projectId;
    dom.description.textContent = local?.description || "Context could not be loaded.";
    dom.meta.textContent = `Context unavailable: ${error.message}`;
    applyDatasetOptions();
    showError(`Project context could not be loaded: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

async function selectProject(projectId) {
  state.projectId = projectId || null;
  if (dom.picker.value !== state.projectId) dom.picker.value = state.projectId ?? "";
  await loadContext(state.projectId);
}

async function loadProviderStatus() {
  try {
    const data = await api("/api/assistant/status");
    state.providerAvailable = data.available === true;
    if (state.providerAvailable) {
      dom.banner.classList.add("available");
      dom.bannerTitle.textContent = "A real model provider is reported as available.";
      dom.bannerDetail.textContent = "Chat is enabled only because /api/assistant/status reported an available provider. Generated text is unverified phrasing, not a measurement.";
      dom.chatState.textContent = "Available · unverified phrasing";
      dom.modelInput.disabled = false;
      dom.modelInput.placeholder = "Send a question to the configured provider";
    } else {
      dom.bannerDetail.textContent = data.notice
        || "The composer is disabled. Deterministic question briefs, plan proposals and stored-result explanations still work.";
    }
  } catch (error) {
    dom.bannerDetail.textContent = `Provider status could not be checked (${error.message}); the composer stays disabled.`;
  }
  dom.sendModel.disabled = !state.providerAvailable;
  dom.badge.textContent = state.providerAvailable ? "Real provider · unverified text" : "Deterministic only";
}

// -------------------------------------------------------- deterministic actions

async function understandQuestion(question) {
  if (!question) { showError("Enter a question before requesting a brief."); return; }
  setBusy(true);
  clearError();
  appendEntry("user", { text: question });
  try {
    const body = { question };
    if (state.projectId) body.project = state.projectId;
    const data = await api("/api/assistant/questions", { method: "POST", body });
    appendEntry("brief", { ...data, question });
  } catch (error) {
    appendEntry("error", { message: `Question brief failed: ${error.message}` });
    showError(`Question brief failed: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

async function draftPlan() {
  const typed = dom.planQuestion.value.trim();
  const question = typed || lastUserQuestion();
  if (!question) { showError("Enter a question to plan, or choose a suggested action first."); return; }
  if (!state.projectId) { showError("Select an owned project before drafting a plan."); return; }
  setBusy(true);
  clearError();
  appendEntry("user", { text: `Draft a plan for: ${question}` });
  try {
    const body = { question, project: state.projectId };
    const dataset = dom.planDataset.value.trim();
    if (dataset) body.dataset = dataset;
    const run = dom.runId.value.trim();
    if (run) body.result_run = run;
    const data = await api("/api/assistant/plans", { method: "POST", body });
    appendEntry("plan", data);
  } catch (error) {
    appendEntry("error", { message: `Plan proposal failed: ${error.message}` });
    showError(`Plan proposal failed: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

async function explainResult(runIdOverride) {
  const runId = String(runIdOverride ?? dom.runId.value ?? "").trim();
  if (!RUN_ID.test(runId)) {
    showError("Enter a valid stored run_id (job_<16 hex> or run_<16 hex>) before explaining a result.");
    return;
  }
  setBusy(true);
  clearError();
  dom.runId.value = runId;
  state.runId = runId;
  dom.runBadge.hidden = true;
  appendEntry("user", { text: `Explain public/reference stored result ${runId}` });
  try {
    const body = { run_id: runId };
    const question = dom.planQuestion.value.trim();
    if (question) body.question = question;
    const data = await api("/api/assistant/interpret", { method: "POST", body });
    // Only a genuine stored-artifact payload earns the badge. An honest
    // not_available payload or any error leaves it hidden.
    dom.runBadge.hidden = data.status === "not_available" || !data.deterministic;
    appendEntry("interpret", data);
  } catch (error) {
    appendEntry("error", { message: `Stored-result interpretation failed: ${error.message}` });
    showError(`Stored-result interpretation failed: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

// Dormant path: only reachable when /api/assistant/status reported a real
// provider. No text is simulated if the stream is empty or fails.
async function sendToModel(message) {
  if (!state.providerAvailable || !message) return;
  appendEntry("user", { text: message });
  const li = el("li", "ra-message chat");
  li.append(el("p", "ra-message-label", "Model response · real provider"));
  const text = el("p", "ra-message-body", "");
  li.append(text);
  dom.messages.append(li);
  dom.timelineNote.hidden = true;
  let received = false;
  try {
    const response = await fetch("/api/assistant/chat", {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ message, stream: true })
    });
    if (!response.ok || !response.body) throw new Error("provider chat unavailable");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const kind = /^event:\s*(.+)$/m.exec(frame)?.[1] ?? "message";
        const raw = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim()).join("\n");
        if (!raw || raw === "[DONE]") continue;
        if (kind === "error") {
          text.textContent = `Provider error: ${raw.slice(0, 400)}`;
          return;
        }
        let displayed = raw;
        try {
          const parsed = JSON.parse(raw);
          displayed = typeof parsed.delta === "string" ? parsed.delta
            : typeof parsed.reply === "string" ? parsed.reply : raw;
        } catch { /* plain text frame */ }
        if (displayed) { received = true; text.textContent += displayed; }
      }
    }
    if (!received) text.textContent = "No response text was received. Nothing was generated.";
  } catch (error) {
    text.textContent = `Provider request failed (${error.message}). Nothing was generated.`;
  }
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
  dom.reloadContext.addEventListener("click", () => { loadContext(state.projectId); });
  dom.draftPlan.addEventListener("click", () => { draftPlan(); });
  dom.explainResult.addEventListener("click", () => { explainResult(); });
  for (const button of dom.suggested.querySelectorAll("button")) {
    button.addEventListener("click", () => {
      const action = button.dataset.action;
      if (action === "understand") understandQuestion(button.dataset.question ?? "");
      else if (action === "interpret") explainResult();
    });
  }
  dom.composer.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!state.providerAvailable) return;
    const message = dom.modelInput.value.trim();
    if (!message) return;
    dom.modelInput.value = "";
    sendToModel(message);
  });
  dom.modelInput.addEventListener("input", () => {
    if (state.providerAvailable && !state.busy) dom.sendModel.disabled = !dom.modelInput.value.trim();
  });
}

async function init() {
  const params = new URL(window.location.href).searchParams;
  state.conversations = loadConversations();
  const requestedConversation = params.get("conversation");
  if (requestedConversation && state.conversations.some((item) => item.id === requestedConversation)) {
    state.activeId = requestedConversation;
  } else if (requestedConversation && CONVERSATION_ID.test(requestedConversation)) {
    newConversation(requestedConversation);
  } else if (state.conversations.length) {
    state.activeId = state.conversations[0].id;
  }
  wireControls();
  renderConversations();
  renderTimeline();
  loadProviderStatus();
  await loadProjects();
  const projectParam = params.get("project");
  if (projectParam && state.projects.some((project) => project.id === projectParam)) {
    await selectProject(projectParam);
  }
  const runParam = params.get("run_id");
  if (runParam && RUN_ID.test(runParam)) await explainResult(runParam);
}

init();
