const MAX_PHYLO_FASTA_CHARS = 65536;
const PLAN_ID = /^plan_[0-9a-f]{16}$/;
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,200}$/;

function safeText(value, limit = 300) {
  return typeof value === "string"
    ? value.slice(0, limit).replace(/X-API-Key\s*:\s*\S+/gi, "[redacted]")
    : "";
}

function validProviderId(value) {
  return typeof value === "string" && PROVIDER_ID.test(value);
}

async function responseBody(response) {
  try {
    const value = await response.json();
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

async function postRun(payload, fetchImpl) {
  const response = await fetchImpl("/api/ai/workflows/phylo/run", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload)
  });
  return { status: response.status, ok: response.ok, body: await responseBody(response) };
}

export async function sha256Hex(value, cryptoImpl = globalThis.crypto) {
  if (typeof value !== "string") throw new TypeError("FASTA must be text.");
  if (!cryptoImpl?.subtle?.digest) throw new Error("Secure browser fingerprinting is unavailable.");
  const bytes = new TextEncoder().encode(value);
  const digest = await cryptoImpl.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Submit one Galaxy workflow after an explicit researcher click.
 * The exact FASTA is fingerprinted locally, and the Worker independently
 * recomputes it before accepting approved=true and consent_granted=true.
 */
export async function submitPhyloChatWorkflow({
  fasta,
  filename = "phylo.fasta",
  objective = "Align homologous sequences and infer a phylogenetic tree"
} = {}, {
  fetchImpl = globalThis.fetch,
  cryptoImpl = globalThis.crypto
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("The workflow service is unavailable.");
  if (typeof fasta !== "string" || !fasta.trim()) throw new TypeError("FASTA input is required.");
  if (fasta.length > MAX_PHYLO_FASTA_CHARS) throw new RangeError("FASTA input exceeds the 65,536-character chat limit.");
  const reviewedHash = await sha256Hex(fasta, cryptoImpl);
  const payload = {
    fasta_text: fasta,
    filename: safeText(filename, 100) || "phylo.fasta",
    objective: safeText(objective, 500) || "Align homologous sequences and infer a phylogenetic tree",
    sequence_type: "dna",
    reviewed_input_sha256: reviewedHash,
    approved: true,
    consent_granted: true
  };
  const result = await postRun(payload, fetchImpl);
  return { ...result, reviewed_input_sha256: reviewedHash };
}

/** Read-only provider status for a job already returned by the Worker. */
export async function readPhyloProviderJob(jobId, planId, {
  fetchImpl = globalThis.fetch
} = {}) {
  if (!validProviderId(jobId) || typeof planId !== "string" || !PLAN_ID.test(planId)) {
    throw new TypeError("The Galaxy job reference is invalid.");
  }
  const url = "/api/ai/workflows/phylo/tool?job_id=" + encodeURIComponent(jobId)
    + "&plan_id=" + encodeURIComponent(planId);
  const response = await fetchImpl(url, { method: "GET", credentials: "same-origin", headers: { Accept: "application/json" } });
  const body = await responseBody(response);
  if (!response.ok) {
    const error = new Error(safeText(body.error, 240) || "Galaxy job status could not be read.");
    error.status = response.status;
    error.code = safeText(body.code, 100);
    throw error;
  }
  let provider = {};
  try { provider = JSON.parse(typeof body.body === "string" ? body.body : "{}"); } catch {}
  const raw = String(provider.state ?? provider.status ?? "").toLowerCase();
  const status = ["ok", "success", "succeeded"].includes(raw) ? "succeeded"
    : ["failed", "error", "deleted", "cancelled", "canceled", "discarded"].includes(raw) ? "failed"
    : "running";
  return { status, provider_status: raw || "unknown" };
}

/**
 * Resume a real, already-submitted MAFFT job. When iqtreeJobId is supplied,
 * the request is read-only and recovers the existing IQ-TREE output as well.
 * Without it, the existing Worker resumes the MAFFT output and continues the
 * already-approved workflow by submitting IQ-TREE, without resubmitting MAFFT.
 */
export async function resumePhyloChatWorkflow({
  fasta,
  filename = "phylo.fasta",
  objective = "Align homologous sequences and infer a phylogenetic tree",
  reviewedInputHash,
  historyId,
  mafftJobId,
  iqtreeJobId = null
} = {}, {
  fetchImpl = globalThis.fetch,
  cryptoImpl = globalThis.crypto
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("The workflow service is unavailable.");
  if (typeof fasta !== "string" || !fasta.trim()) throw new TypeError("FASTA input is required for recovery.");
  if (fasta.length > MAX_PHYLO_FASTA_CHARS) throw new RangeError("FASTA input exceeds the chat limit.");
  if (typeof historyId !== "string" || !historyId || historyId.length > 200
      || /[\u0000-\u001f\u007f]/.test(historyId)) {
    throw new TypeError("The original Galaxy history reference is missing.");
  }
  if (!validProviderId(mafftJobId) || (iqtreeJobId !== null && !validProviderId(iqtreeJobId))) {
    throw new TypeError("The original Galaxy job reference is invalid.");
  }
  const actualHash = await sha256Hex(fasta, cryptoImpl);
  if (actualHash !== reviewedInputHash) throw new Error("The FASTA changed after the Galaxy run was approved. No recovery request was sent.");
  const payload = {
    fasta_text: fasta,
    filename: safeText(filename, 100) || "phylo.fasta",
    objective: safeText(objective, 500) || "Align homologous sequences and infer a phylogenetic tree",
    sequence_type: "dna",
    reviewed_input_sha256: actualHash,
    approved: true,
    consent_granted: true,
    resume_provider_job_id: mafftJobId,
    history_id: historyId,
    ...(iqtreeJobId ? { resume_iqtree_provider_job_id: iqtreeJobId } : {})
  };
  return { ...(await postRun(payload, fetchImpl)), reviewed_input_sha256: actualHash };
}

/**
 * Project the full Worker result to a bounded, browser-local record. No raw
 * FASTA, provider credentials, provider responses, or downloaded report text
 * is retained. The real tree/alignment are retained only when each fits the
 * bounded browser-history budget.
 */
export function compactPhyloChatResult(body, previous = {}) {
  const source = body && typeof body === "object" ? body : {};
  const validation = source.validation && typeof source.validation === "object" ? source.validation : {};
  const alignment = validation.alignment && typeof validation.alignment === "object" ? validation.alignment : {};
  const tree = validation.tree && typeof validation.tree === "object" ? validation.tree : {};
  const metrics = source.metrics && typeof source.metrics === "object" ? source.metrics : {};
  const provenance = (Array.isArray(source.provenance) ? source.provenance : []).slice(0, 12).map((step) => ({
    step_id: safeText(step?.step_id, 80),
    status: safeText(step?.status, 40),
    provider_job_id: validProviderId(step?.provider_job_id) ? step.provider_job_id : null,
    tool_version: safeText(step?.tool_version, 80),
    started_at: safeText(step?.started_at, 40),
    finished_at: safeText(step?.finished_at, 40)
  })).filter((step) => step.step_id);
  const findStep = (id) => provenance.find((step) => step.step_id === id);
  const planId = typeof source.plan_id === "string" && PLAN_ID.test(source.plan_id) ? source.plan_id : previous.plan_id ?? null;
  const historyId = safeText(source.history_id, 200) || previous.history_id || null;
  const mafft = findStep("galaxy_mafft");
  const iqtree = findStep("galaxy_iqtree");
  const workflowCompleted = source.workflow_completed === true;
  const hasRunningProviderJob = provenance.some((step) =>
    ["galaxy_mafft", "galaxy_iqtree"].includes(step.step_id)
      && step.status === "running" && Boolean(step.provider_job_id));
  const warnings = (Array.isArray(source.metrics?.warnings) ? source.metrics.warnings
    : Array.isArray(validation.warnings) ? validation.warnings : []).slice(0, 12).map((item) => safeText(String(item), 220));
  const treeNewick = typeof source.tree_newick === "string" && source.tree_newick.length <= 100000
    ? source.tree_newick : null;
  const alignmentText = typeof source.alignment_text === "string" && source.alignment_text.length <= 100000
    ? source.alignment_text : null;
  const state = workflowCompleted ? "completed"
    : hasRunningProviderJob ? "pending"
    : source.error || validation.status === "failed" || validation.status === "fail" ? "failed"
    : previous.state === "submitting" ? "submission_unknown" : "failed";
  const toolVersions = source.tool_versions && typeof source.tool_versions === "object"
    ? {
      mafft: safeText(source.tool_versions.mafft?.version ?? source.tool_versions.mafft, 80),
      iqtree: safeText(source.tool_versions.iqtree?.version ?? source.tool_versions.iqtree, 80)
    } : {};
  return {
    ...previous,
    state,
    reviewed_input_sha256: /^[a-f0-9]{64}$/i.test(String(source.input_sha256 ?? previous.reviewed_input_sha256 ?? ""))
      ? String(source.input_sha256 ?? previous.reviewed_input_sha256).toLowerCase() : previous.reviewed_input_sha256 ?? null,
    plan_id: planId,
    history_id: historyId,
    job_ids: source.job_ids && typeof source.job_ids === "object" ? {
      mafft: safeText(source.job_ids.galaxy_mafft, 100),
      iqtree: safeText(source.job_ids.galaxy_iqtree, 100)
    } : previous.job_ids ?? {},
    provider_jobs: {
      mafft: mafft?.provider_job_id ?? previous.provider_jobs?.mafft ?? null,
      iqtree: iqtree?.provider_job_id ?? previous.provider_jobs?.iqtree ?? null
    },
    provenance,
    validation: {
      status: safeText(validation.status, 40),
      error: safeText(validation.error, 300),
      alignment_valid: alignment.valid === true,
      alignment_records: Number.isFinite(alignment.records) ? alignment.records : null,
      alignment_lengths: Array.isArray(alignment.lengths) ? alignment.lengths.slice(0, 1000).filter(Number.isFinite) : [],
      tree_valid: tree.valid === true,
      tree_taxa: Array.isArray(tree.taxa) ? tree.taxa.slice(0, 1000).map((item) => safeText(String(item), 120)) : [],
      tree_missing: Array.isArray(tree.missing) ? tree.missing.slice(0, 100).map((item) => safeText(String(item), 120)) : [],
      tree_unknown: Array.isArray(tree.unknown) ? tree.unknown.slice(0, 100).map((item) => safeText(String(item), 120)) : [],
      warnings
    },
    metrics: {
      alignment: metrics.alignment && typeof metrics.alignment === "object" ? metrics.alignment : null,
      tree: metrics.tree && typeof metrics.tree === "object" ? metrics.tree : null
    },
    tree_source: safeText(source.tree_source, 80),
    tool_versions: toolVersions,
    tree_newick: treeNewick,
    alignment_text: alignmentText,
    tree_download_available: Boolean(treeNewick),
    alignment_download_available: Boolean(alignmentText),
    error: safeText(source.error, 300) || safeText(source.error_code, 100) || ""
  };
}

/** One status/continuation action; it never resubmits MAFFT or IQ-TREE. */
export async function advancePhyloChatWorkflow(run, context, {
  fetchImpl = globalThis.fetch,
  cryptoImpl = globalThis.crypto
} = {}) {
  const current = run && typeof run === "object" ? run : {};
  const planId = current.plan_id;
  const historyId = current.history_id;
  const mafftJobId = current.provider_jobs?.mafft;
  const iqtreeJobId = current.provider_jobs?.iqtree;
  if (!planId || !historyId || !validProviderId(mafftJobId)) {
    throw new Error("The stored Galaxy job references are incomplete. Open the phylogenetics page to inspect this run; do not submit a duplicate.");
  }
  const steps = (Array.isArray(current.provenance) ? current.provenance : []).map((item) => ({ ...item }));
  const mafft = steps.find((item) => item.step_id === "galaxy_mafft");
  const iqtree = steps.find((item) => item.step_id === "galaxy_iqtree");
  if (!mafft) throw new Error("The original MAFFT job is not present in the workflow provenance.");
  const resolve = async (step) => {
    if (step.status === "succeeded") return "succeeded";
    if (step.status === "failed") return "failed";
    const result = await readPhyloProviderJob(step.provider_job_id, planId, { fetchImpl });
    step.status = result.status;
    return result.status;
  };
  const mafftStatus = await resolve(mafft);
  if (mafftStatus === "failed") return { kind: "failed", run: { ...current, state: "failed", provenance: steps }, message: "Galaxy reported a failed MAFFT alignment. No IQ-TREE job was started." };
  if (mafftStatus !== "succeeded") return { kind: "pending", run: { ...current, state: "pending", provenance: steps } };
  if (iqtree) {
    const iqtreeStatus = await resolve(iqtree);
    if (iqtreeStatus === "failed") return { kind: "failed", run: { ...current, state: "failed", provenance: steps }, message: "Galaxy reported a failed IQ-TREE inference. No result was fabricated." };
    if (iqtreeStatus !== "succeeded") return { kind: "pending", run: { ...current, state: "pending", provenance: steps } };
  }
  let resumed;
  try {
    resumed = await resumePhyloChatWorkflow({
      fasta: context.fasta,
      filename: context.filename,
      objective: context.objective,
      reviewedInputHash: current.reviewed_input_sha256,
      historyId,
      mafftJobId,
      iqtreeJobId: iqtree?.provider_job_id ?? null
    }, { fetchImpl, cryptoImpl });
  } catch (error) {
    // A lost response after the Worker began resuming may mean IQ-TREE was
    // accepted. The UI must lock out any automatic retry to avoid duplicates.
    error.code = "resume_submission_unknown";
    throw error;
  }
  const updated = compactPhyloChatResult(resumed.body, current);
  if (!resumed.ok && updated.state !== "pending" && updated.state !== "completed") {
    return { kind: "failed", run: { ...updated, state: "failed" }, message: updated.error || "The Galaxy workflow could not be resumed." };
  }
  if (updated.state === "completed") return { kind: "completed", run: updated };
  return { kind: "pending", run: updated };
}
