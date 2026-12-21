// M7.11 website controller — multi-FASTA validation, metadata-only plan,
// approval gate, real run response, interactive tree, metrics and downloads.
// No illustrative tree, fixture or fabricated result is ever rendered.
import { parseNewick, renderTree, analyzeTree } from "./phylo-tree-view.js";
import { capturePhyloRun } from "./research-history.js";
import { fillDefaultObjective } from "./workflow-defaults.js?v=workflow-defaults-20261210-1";

const $ = (id) => document.getElementById(id);
if (typeof window !== "undefined") window.__phylo = { renderTree, parseNewick, analyzeTree };
let state = { fasta: "", filename: "", objective: "", validation: null, body: null, treeView: null, pollTimer: null };
let fastaRevision = 0;



async function sha256(text) {
  try {
    const bytes = new TextEncoder().encode(text);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    // Fingerprinting failure must not create an approval-ready plan. The Worker
    // independently recomputes this digest before honoring the approval.
    return null;
  }
}

function recordList(text) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!source.trim()) return { records: [], errors: [] };
  if (!source.trimStart().startsWith(">")) return { records: [], errors: ["FASTA must begin with a '>' header line."] };
  const records = [];
  let current = null;
  const errors = [];
  source.split("\n").forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!line) return;
    if (line.startsWith(">")) {
      if (current) records.push(current);
      const name = line.slice(1).trim();
      if (!name) errors.push(`Line ${index + 1}: empty FASTA identifier.`);
      current = { name, sequence: "", headerLine: index + 1 };
    } else if (current) {
      current.sequence += line.replace(/\s+/g, "");
    } else {
      errors.push(`Line ${index + 1}: sequence text before any header.`);
    }
  });
  if (current) records.push(current);
  return { records, errors };
}

const MAX_FASTA_BYTES = 65536;

function validateMultiFasta(text) {
  const { records, errors } = recordList(text);
  const byteSize = new TextEncoder().encode(String(text ?? "")).byteLength;
  if (byteSize > MAX_FASTA_BYTES) errors.push(`FASTA is ${byteSize.toLocaleString()} bytes; the server limit is ${MAX_FASTA_BYTES.toLocaleString()} bytes.`);
  const dna = /^[ACGTURYSWKMBDHVN-]+$/i;
  const names = records.map((record) => record.name);
  const duplicates = names.filter((name, index) => name && names.indexOf(name) !== index);
  if (duplicates.length) errors.push(`Duplicate identifiers: ${[...new Set(duplicates)].join(", ")}.`);
  for (const record of records) {
    if (!record.sequence) errors.push(`${record.name || `record ${record.headerLine}`}: no sequence data.`);
    else if (!dna.test(record.sequence)) errors.push(`${record.name}: contains non-nucleotide characters.`);
  }
  const lengths = records.map((record) => record.sequence.length).filter((length) => length > 0);
  const uniqueLengths = [...new Set(lengths)].sort((a, b) => a - b);
  // Unequal lengths are EXPECTED for raw homologous 16S sequences before
  // MAFFT. They are informational statistics here, never an input error;
  // equal length is required only for the retrieved aligned output.
  const info = uniqueLengths.length > 1
    ? [`Unequal sequence lengths (${uniqueLengths.join(", ")}): expected before alignment; MAFFT will align them.`]
    : [];
  if (records.length > 1 && new Set(records.map((record) => record.sequence)).size === 1) {
    info.push("All sequences are identical; the alignment may contain no informative differences.");
  }
  if (records.length === 1) errors.push("Single sequence: use 16S identification, not phylogenetics.");
  else if (records.length === 2) errors.push("At least three taxa are required; four or more are recommended.");
  else if (records.length === 0) errors.push("No FASTA records were found.");
  return {
    valid: errors.length === 0,
    byte_size: byteSize,
    byte_limit: MAX_FASTA_BYTES,
    single_sequence: records.length === 1,
    record_count: records.length,
    unique_ids: new Set(names).size,
    duplicates,
    errors,
    info,
    names,
    min_length: lengths.length ? Math.min(...lengths) : null,
    max_length: lengths.length ? Math.max(...lengths) : null,
    lengths: uniqueLengths
  };
}

function appendLine(parent, text, className = "") {
  const item = document.createElement("li");
  item.textContent = text;
  if (className) item.className = className;
  parent.append(item);
  return item;
}

function renderFastaStats(validation) {
  const box = $("phylo-fasta-stats");
  box.replaceChildren();
  if (!validation) {
    box.textContent = "No sequences loaded yet. At least three distinct taxa are required; four or more are recommended.";
    return;
  }
  const summary = document.createElement("p");
  summary.textContent = `Input size: ${validation.byte_size.toLocaleString()} / ${validation.byte_limit.toLocaleString()} bytes. Records: ${validation.record_count}; unique IDs: ${validation.unique_ids}; lengths: ${validation.lengths.join(", ") || "n/a"}${validation.min_length !== null ? ` (min ${validation.min_length}, max ${validation.max_length})` : ""}.`;
  box.append(summary);
  // Informational statistics (e.g. unequal raw lengths) are neutral notes,
  // never validation errors — MAFFT aligns the sequences before tree inference.
  if ((validation.info ?? []).length) {
    const notes = document.createElement("ul");
    for (const note of validation.info) appendLine(notes, note, "is-info");
    box.append(notes);
  }
  if (!validation.valid) {
    const list = document.createElement("ul");
    for (const error of validation.errors) appendLine(list, error, "is-invalid");
    box.append(list);
  } else {
    const pass = document.createElement("p");
    pass.className = "is-valid";
    pass.textContent = validation.record_count >= 4
      ? "Valid multi-FASTA: minimum met and 4+ taxa recommended count met."
      : "Valid multi-FASTA: minimum of three distinct taxa met; four or more are recommended.";
    box.append(pass);
  }
  $("phylo-identify-link").hidden = !validation.single_sequence;
  const selector = $("phylo-reference-select");
  const previouslySelected = new Set([...selector.querySelectorAll("input:checked")].map((input) => input.value));
  selector.replaceChildren();
  for (const name of validation.names) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = name;
    input.checked = previouslySelected.has(name);
    label.append(input, document.createTextNode(` ${name}`));
    selector.append(label);
  }
  $("phylo-reference-fieldset").hidden = validation.names.length === 0;
  const runButton = $("phylo-run");
  if (runButton) runButton.disabled = !validation.valid;
}

function syncFasta({ forceInvalidate = false } = {}) {
  const nextFasta = $("phylo-fasta-text").value;
  const changed = forceInvalidate || nextFasta !== state.fasta;
  if (changed) fastaRevision += 1;
  state.fasta = nextFasta;
  state.validation = validateMultiFasta(state.fasta);
  renderFastaStats(state.validation);
  return changed;
}

$("phylo-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  $("phylo-fasta-text").value = text;
  state.filename = file.name;
  syncFasta({ forceInvalidate: true });
  if (state.validation.valid) {
    fillDefaultObjective($("phylo-objective"), "phylogenetics");
  }
  $("phylo-status").textContent = state.validation.valid
    ? "FASTA ready. Click Run to send these sequences to Galaxy for alignment and tree inference."
    : `Loaded ${file.name}. Fix the validation issues above before running.`;
});

$("phylo-fasta-text").addEventListener("input", () => {
  const changed = syncFasta();
  if (changed) {
    const button = $("phylo-run");
    if (button) button.textContent = "Run phylogenetics";
  }
  $("phylo-status").textContent = changed
    ? "FASTA updated. Validation has been refreshed; click Run when ready."
    : "";
});

$("phylo-objective").addEventListener("input", () => {
  state.objective = $("phylo-objective").value.trim();
});

function consumeAssistantHandoff() {
  const key = "sbt-assistant-handoff-phylo";
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const payload = JSON.parse(raw);
    if (!payload || typeof payload.fasta_text !== "string"
        || !payload.fasta_text.trim() || payload.fasta_text.length > 65536) return;
    $("phylo-fasta-text").value = payload.fasta_text;
    state.filename = typeof payload.filename === "string"
      ? payload.filename.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 100) || "assistant-input.fasta"
      : "assistant-input.fasta";
    localStorage.removeItem(key);
    syncFasta({ forceInvalidate: true });
    if (state.validation?.valid) fillDefaultObjective($("phylo-objective"), "phylogenetics");
    $("phylo-status").textContent =
      "Input preloaded from S Bio Assistant. Review the taxa, then use the existing Run and Galaxy approval controls. No job was submitted.";
  } catch {
    $("phylo-status").textContent =
      "The assistant handoff could not be read from browser storage. Paste the FASTA manually; no Galaxy job was submitted.";
  }
}
consumeAssistantHandoff();


function friendlyError(body, status) {
  const message = String(body?.error ?? "");
  if (/MAFFT|IQ-TREE|schema|tool/i.test(message) && /not available|failure|failed/i.test(message)) {
    return "This Galaxy instance could not provide a required tool or its verified input schema. No tree was inferred.";
  }
  if (/emergency_stop/i.test(message)) {
    return "Galaxy is reachable, but workflow submission is paused by its emergency stop. No job was submitted; an operator must clear the stop before another approved run can start.";
  }
  if (/database|binding/i.test(message)) return "The run record store is unavailable. No job was accepted.";
  if (/multi-fasta|FASTA|three distinct/i.test(message)) return "The submitted dataset did not pass the multi-sequence checks. Nothing was executed.";
  return `The run could not produce verified results (HTTP ${status}). No outputs are claimed.`;
}

function renderProgress(provenance = []) {
  const list = $("phylo-job-list");
  list.replaceChildren();
  const labels = {
    upload_input: "Preparing sequence data",
    galaxy_mafft: "Aligning sequences (MAFFT)",
    galaxy_iqtree: "Inferring tree (IQ-TREE)",
    retrieve_outputs: "Retrieving analysis outputs",
    validate_alignment: "Checking the alignment",
    validate_tree: "Checking the phylogenetic tree",
    generate_report: "Preparing report"
  };
  for (const step of provenance) {
    const label = labels[step.step_id] ?? "Analysis step";
    const status = step.status === "succeeded" ? "Complete"
      : step.status === "running" || step.status === "queued" ? "In progress"
        : step.status === "skipped_due_to_failure" ? "Skipped" : "Needs attention";
    appendLine(list, `${label} — ${status}`, step.status === "succeeded" ? "is-valid" : "is-info");
  }
  if (!list.childElementCount) appendLine(list, "Preparing analysis…");
}
function renderMetrics(metrics, labelNormalization = null, treeSource = null) {
  const table = $("phylo-metrics");
  table.replaceChildren();
  const body = document.createElement("tbody");
  const add = (label, value) => {
    const row = document.createElement("tr");
    const key = document.createElement("th");
    key.scope = "row";
    key.textContent = label;
    const cell = document.createElement("td");
    cell.textContent = value ?? "not available";
    row.append(key, cell);
    body.append(row);
  };
  const alignment = metrics?.alignment;
  const tree = metrics?.tree;
  add("Alignment records", alignment?.sequence_count);
  add("Alignment length (columns)", alignment?.alignment_length);
  add("Gap characters", alignment?.gap_count);
  add("Conserved columns", alignment?.conserved_columns);
  add("Variable columns", alignment?.variable_columns);
  add("Tree tips", tree?.tip_count);
  add("Internal nodes", tree?.internal_node_count);
  add("Parsed support values", tree?.support_value_count);
  add("Branch lengths valid (finite)", tree ? (tree.branch_length_valid ? "yes" : "no") : null);
  add("Branch lengths non-negative", tree ? (tree.branch_length_nonnegative ? "yes" : "no") : null);
  add("Branch lengths complete", tree ? (tree.branch_lengths_complete ? "yes" : "no") : null);
  add("Invalid branch lengths", tree?.branch_lengths?.invalid_count);
  add("Negative branch lengths", tree?.branch_lengths?.negative_count);
  add("Layout", tree ? (tree.usable_for_length_layout ? "branch-length aware" : "cladogram") : null);
  add("Warnings", (metrics?.warnings ?? []).join(", ") || "none");
  add("Rooting status", tree?.rooting?.status);
  add("Rooting basis", tree?.rooting?.basis);
  add("Taxon label mapping", labelNormalization);
  add("Tree source", treeSource);
  table.append(body);
}

function renderInterpretation(body) {
  const alignment = body.metrics?.alignment;
  const tree = body.metrics?.tree;
  const parts = [];
  if (alignment) parts.push(`The retrieved alignment contains ${alignment.sequence_count} sequences across ${alignment.alignment_length ?? "unknown"} columns, with ${alignment.gap_count} gap characters and ${alignment.conserved_columns} conserved columns.`);
  if (tree) {
    parts.push(`The parsed tree has ${tree.tip_count} tips and ${tree.internal_node_count} internal nodes; ${tree.support_value_count} internal support labels were parsed.`);
    const negatives = tree.branch_lengths?.negative_count ?? 0;
    if (!tree.branch_length_valid) parts.push("At least one branch length is not finite or not parseable; the tree is drawn as a cladogram.");
    else if (negatives > 0) parts.push(`${negatives} finite negative ML branch length(s) were retained verbatim (not clamped); the tree is drawn as a cladogram.`);
    else if (!tree.usable_for_length_layout) parts.push("Branch lengths are incomplete; the tree is drawn as a cladogram.");
    else parts.push("All branch lengths are finite, non-negative and present, so branch-length-aware layout is used.");
    parts.push(`Rooting: ${tree.rooting?.status ?? "unknown"}. ${tree.rooting?.basis ?? ""} No outgroup was invented.`);
  }
  if (body.tree_source) parts.push(`Displayed tree source: ${body.tree_source}.`);
  if ((body.tree_artifacts ?? []).length > 1) {
    parts.push(`Tree-related artifacts retained separately: ${body.tree_artifacts.map((item) => item.name).join(", ")}.`);
  }
  const reportNote = body.resume_iqtree?.rooting_note;
  if (reportNote) parts.push(`Report note (verbatim): ${reportNote}`);
  if ((body.metrics?.warnings ?? []).length) {
    parts.push(`Warnings: ${body.metrics.warnings.join(", ")}. These are retained as evidence, not silently corrected.`);
  }
  parts.push("These are descriptive checks of the retrieved datasets. Topological accuracy, substitution model choice, taxonomic sampling and publication-grade interpretation require independent validation.");
  $("phylo-interpretation").textContent = parts.join(" ");
}

// Optional, explicit opt-in only. No chat request is made on page load or on
// results render: the deterministic interpretation above is always shown, and
// a 503 from any model provider must never become a console error here.
async function requestOptionalAiPhrasing() {
  const status = $("phylo-ai-status");
  const phrase = $("phylo-ai-phrasing");
  const button = $("phylo-ai-optin");
  const body = state.body;
  if (!body) return;
  button.disabled = true;
  phrase.hidden = true;
  status.textContent = "Requesting optional AI-generated phrasing through S Bio Assistant…";
  try {
    // Only deterministic metrics enter the message: no sequences, tree text,
    // run ids, provenance or model-generated findings.
    const facts = { alignment: body.metrics?.alignment ?? null, tree: body.metrics?.tree ?? null };
    const response = await fetch("/api/assistant/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        message: `Rephrase these deterministic workflow metrics in plain language without adding scientific claims or citations: ${JSON.stringify(facts)}`,
        stream: false
      })
    });
    if (!response.ok) throw new Error(`assistant_http_${response.status}`);
    const result = await response.json();
    if (!result?.reply) throw new Error("no_reply");
    status.textContent = "AI-generated phrasing — unverified, not scientific evidence:";
    phrase.textContent = result.reply;
    phrase.hidden = false;
  } catch (error) {
    status.textContent = `AI phrasing is unavailable (${error?.message ?? error}). The deterministic metrics and evidence-based interpretation above remain the record.`;
  } finally {
    button.disabled = false;
  }
}

$("phylo-ai-optin")?.addEventListener("click", () => { requestOptionalAiPhrasing(); });

function renderDownloads(body, view) {
  const list = $("phylo-downloads");
  list.replaceChildren();
  const addButton = (label, handler, disabled = false) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.disabled = disabled;
    if (!disabled) button.addEventListener("click", handler);
    item.append(button);
    list.append(item);
  };
  addButton("Download Newick", () => view.exportNewick(), !body.tree_newick);
  addButton("Export SVG", () => view?.exportSvg?.(), !view?.svg);
  addButton("Download alignment FASTA", () => view.exportAlignment(body.alignment_text), !body.alignment_text);
  addButton("Download analysis report (JSON)", () => view.exportReport({
    run_id: body.run_id, plan_id: body.plan_id, input_sha256: body.input_sha256,
    tool_versions: body.tool_versions, metrics: body.metrics,
    validation: { status: body.validation?.status, retrieval_errors: body.validation?.retrieval_errors ?? [] },
    limitations: ["Research use only", "No publication-grade inference", "Rooting not established without an outgroup"]
  }));
  if (body.job_ids?.galaxy_iqtree || body.job_ids?.galaxy_mafft) {
    const jobId = body.job_ids.galaxy_iqtree ?? body.job_ids.galaxy_mafft;
    const link = $("phylo-report-link");
    link.href = `/api/ai/jobs/${encodeURIComponent(jobId)}/report?format=html`;
    link.hidden = false;
  } else {
    $("phylo-report-link").hidden = true;
  }
}


async function waitForPhyloProviderJob(providerJobId, planId, label) {
  const maxAttempts = 120;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const response = await fetch(
      `/api/ai/workflows/phylo/tool?job_id=${encodeURIComponent(providerJobId)}&plan_id=${encodeURIComponent(planId)}`,
      { headers: { Accept: "application/json" } }
    );
    if (!response.ok) throw new Error(`${label} status could not be checked (HTTP ${response.status}).`);
    const result = await response.json();
    let provider = {};
    try { provider = JSON.parse(result.body ?? "{}"); } catch {}
    const status = String(provider.state ?? provider.status ?? "").toLowerCase();
    if (["ok", "success", "succeeded"].includes(status)) return { status: "succeeded" };
    if (["failed", "error", "deleted", "cancelled", "canceled", "discarded"].includes(status)) {
      return { status: "failed", detail: `${label} reported ${status}.` };
    }
    $("phylo-status").textContent = `${label} is still processing on Galaxy. Results will appear here automatically.`;
    await new Promise((resolve) => setTimeout(resolve, 7000));
  }
  return { status: "running", detail: `${label} is still running on Galaxy. This input remains locked to prevent a duplicate submission.` };
}

async function resumePhyloFromExistingJobs(context, mafftJobId, iqtreeJobId = null) {
  const payload = {
    fasta_text: context.fasta,
    filename: context.filename,
    objective: context.objective,
    sequence_type: "dna",
    reviewed_input_sha256: context.hash,
    approved: true,
    consent_granted: true,
    resume_provider_job_id: mafftJobId,
    history_id: context.historyId,
    ...(iqtreeJobId ? { resume_iqtree_provider_job_id: iqtreeJobId } : {})
  };
  const response = await fetch("/api/ai/workflows/phylo/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  let body = {};
  try { body = await response.json(); } catch {}
  return { response, body };
}

async function completePendingPhyloWorkflow(initialResponse, initialBody, context) {
  let current = { response: initialResponse, body: initialBody };
  for (let phase = 0; phase < 3; phase += 1) {
    const provenance = current.body?.provenance ?? [];
    const mafft = provenance.find((step) => step.step_id === "galaxy_mafft");
    const iqtree = provenance.find((step) => step.step_id === "galaxy_iqtree");
    const mafftJobId = mafft?.provider_job_id;
    const iqtreeJobId = iqtree?.provider_job_id;
    const planId = current.body?.plan_id;
    const historyId = current.body?.history_id;

    if (current.body?.workflow_completed === true) return current;
    if (!mafftJobId || !historyId || !planId) return current;
    const resumeContext = { ...context, historyId };

    if (mafft.status === "running") {
      const status = await waitForPhyloProviderJob(mafftJobId, planId, "MAFFT alignment");
      if (status.status !== "succeeded") {
        current.body.error = status.detail ?? "MAFFT did not complete.";
        if (status.status === "failed" && mafft) mafft.status = "failed";
        return current;
      }
    }

    if (iqtreeJobId && iqtree.status === "running") {
      const status = await waitForPhyloProviderJob(iqtreeJobId, planId, "IQ-TREE inference");
      if (status.status !== "succeeded") {
        current.body.error = status.detail ?? "IQ-TREE did not complete.";
        if (status.status === "failed" && iqtree) iqtree.status = "failed";
        return current;
      }
    }

    if (!iqtreeJobId) {
      current = await resumePhyloFromExistingJobs(resumeContext, mafftJobId);
      continue;
    }

    // Both jobs are already complete. Reopen their real outputs read-only;
    // this request must not submit MAFFT or IQ-TREE a second time.
    current = await resumePhyloFromExistingJobs(resumeContext, mafftJobId, iqtreeJobId);
    if (current.body?.workflow_completed === true) return current;
    return current;
  }
  return current;
}

$("phylo-run").addEventListener("click", async () => {
  // One click is the user's explicit consent to send this exact FASTA to
  // Galaxy Europe for MAFFT and IQ-TREE. The Worker revalidates the sequence
  // fingerprint and checks its own provider/usage policy before submission.
  syncFasta();
  if (!state.validation?.valid) {
    $("phylo-status").textContent = "Correct the FASTA validation issues before running.";
    return;
  }
  const fastaSnapshot = $("phylo-fasta-text").value;
  const revision = fastaRevision;
  const filenameSnapshot = state.filename || "phylo.fasta";
  // Keep the editable field snapshot separate from its optional fallback.
  // Comparing the raw empty field to the fallback text would reject every
  // account-free, one-click run even when the researcher changed nothing.
  const objectiveFieldSnapshot = $("phylo-objective").value.trim();
  const objectiveSnapshot = objectiveFieldSnapshot
    || "Align homologous sequences and infer a phylogenetic tree";
  // Reveal the status surface before asynchronous fingerprinting. A browser
  // crypto failure or input-change race must still produce visible feedback,
  // not a silent click with a hidden results panel.
  const button = $("phylo-run");
  button.disabled = true;
  button.textContent = "Preparing…";
  $("phylo-results").hidden = false;
  $("phylo-progress").hidden = true;
  $("phylo-status").textContent = "Verifying the exact FASTA that will be submitted. No data has been sent yet.";
  $("phylo-job-list").replaceChildren();
  appendLine($("phylo-job-list"), "Checking the sequence fingerprint. No external request has been made.");

  let currentHash = null;
  try {
    currentHash = await sha256(fastaSnapshot);
  } catch {
    // Secure-context Web Crypto is required for the server-verifiable input
    // fingerprint. Do not submit unverified bytes, and never leave the Run
    // control stuck in a disabled "Preparing" state.
    $("phylo-status").textContent = "This browser could not verify the FASTA fingerprint. No data was sent. Open the secure site (HTTPS) or use a supported browser, then try again.";
    button.disabled = !state.validation?.valid;
    button.textContent = "Run phylogenetics";
    return;
  }
  if (!currentHash || revision !== fastaRevision
      || $("phylo-fasta-text").value !== fastaSnapshot
      || $("phylo-objective").value.trim() !== objectiveFieldSnapshot) {
    $("phylo-status").textContent = !currentHash
      ? "Could not verify the FASTA fingerprint in this browser. No data was sent; reload the page or try another browser."
      : "The input changed while preparing the run. Review the current sequences and click Run again.";
    button.disabled = !state.validation?.valid;
    button.textContent = "Run phylogenetics";
    return;
  }

  button.textContent = "Running…";
  $("phylo-status").textContent = "Sending the approved sequences to Galaxy for MAFFT alignment and IQ-TREE inference…";
  $("phylo-progress").hidden = false;
  $("phylo-job-list").replaceChildren();
  appendLine($("phylo-job-list"), "Submitting sequence data. Waiting for provider status…");

  let response;
  let body;
  try {
    response = await fetch("/api/ai/workflows/phylo/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fasta_text: fastaSnapshot,
        filename: filenameSnapshot,
        objective: objectiveSnapshot,
        sequence_type: "dna",
        reviewed_input_sha256: currentHash,
        approved: true,
        consent_granted: true
      })
    });
    body = await response.json();
  } catch {
    $("phylo-status").textContent = "The workflow service could not be reached. No result is available.";
    button.disabled = !state.validation?.valid;
    button.textContent = "Run phylogenetics";
    return;
  }

  if (response.status === 202) {
    try {
      const completed = await completePendingPhyloWorkflow(response, body, {
        fasta: fastaSnapshot, filename: filenameSnapshot, objective: objectiveSnapshot, hash: currentHash
      });
      response = completed.response;
      body = completed.body;
    } catch (error) {
      $("phylo-status").textContent = `Galaxy accepted this analysis, but progress could not be retrieved: ${error?.message ?? error}. No duplicate job was submitted.`;
      button.textContent = "Job still running";
      button.disabled = true;
      state.body = body;
      return;
    }
  }

  state.body = body;
  try {
    capturePhyloRun(body, { objective: objectiveSnapshot, sequence_ids: state.validation?.names ?? [] });
  } catch {
    // Browser-local history is optional; it must never block a result.
  }
  renderProgress(body.provenance ?? []);
  const pass = body.validation?.status === "pass" || body.validation?.status === "pass_with_warnings";
  const completed = body.workflow_completed === true && pass;
  $("phylo-status").textContent = !response.ok || !completed
    ? `Analysis did not complete: ${friendlyError(body, response.status)}`
    : body.validation?.status === "pass_with_warnings"
      ? `Tree generated and validated, with warnings: ${(body.validation.warnings ?? []).join(", ")}.`
      : "Tree generated and validated successfully.";

  $("phylo-results").hidden = false;
  renderMetrics(body.metrics, body.validation?.label_normalization, body.tree_source);
  renderInterpretation(body);
  $("phylo-provenance").textContent = JSON.stringify(body.provenance ?? [], null, 2);
  $("phylo-validation").textContent = `Alignment: ${body.validation?.alignment?.valid ? "PASS" : "not validated"}; Tree: ${body.validation?.tree?.valid ? "PASS" : "not validated"}.`;

  const queryTaxon = $("phylo-query-taxon").value.trim();
  const referenceTaxa = [...$("phylo-reference-select").querySelectorAll("input:checked")].map((input) => input.value);
  const treeMount = $("phylo-tree");
  if (typeof body.tree_newick === "string" && body.tree_newick.trim()) {
    state.treeView = renderTree(body.tree_newick, treeMount, {
      metrics: body.metrics, queryTaxon, referenceTaxa,
      inspector: document.createElement("div"),
      onSelect: ({ kind, name, branch_length }) => {
        if (kind !== "tip") return;
        const inspector = treeMount?.querySelector(".phylo-inspector");
        if (!inspector) return;
        const token = String(name ?? "").trim().split(/\\s+/)[0] || "";
        const detail = body.validation?.label_normalization === "first_token_accession"
          ? ` Accession token: ${token}.` : "";
        inspector.textContent = `Taxon ${name ?? "unnamed"}.${detail} Branch length: ${branch_length ?? "not available"}.`;
      }
    });
  } else {
    state.treeView = null;
    treeMount.replaceChildren();
    treeMount.textContent = "No tree is available because no verified Newick output was retrieved.";
  }

  const alignmentBox = $("phylo-alignment");
  if (body.alignment_text) {
    const pre = document.createElement("pre");
    pre.textContent = body.alignment_text;
    alignmentBox.replaceChildren(pre);
  } else {
    alignmentBox.textContent = "No verified alignment was retrieved.";
  }
  renderDownloads(body, state.treeView);
  $("phylo-ai-optin").hidden = !completed;
  $("phylo-ai-status").textContent = "AI-generated phrasing is optional and is not scientific evidence.";
  $("phylo-ai-phrasing").hidden = true;
  const providerJobPending = (body.provenance ?? []).some((step) =>
    ["galaxy_mafft", "galaxy_iqtree"].includes(step.step_id)
    && step.status === "running" && Boolean(step.provider_job_id));
  if (providerJobPending) {
    $("phylo-status").textContent = "Galaxy accepted this analysis and is still processing it. This FASTA is locked to prevent a duplicate submission. Change the input to start a different run.";
  }
  button.textContent = completed ? "Run again" : providerJobPending ? "Job still running" : "Try again";
  button.disabled = providerJobPending || !state.validation?.valid;
});
