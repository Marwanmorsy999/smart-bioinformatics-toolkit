// Runs the microbiome and protein workflows for the assistant chat, using the
// same Worker routes as their pages. Every value shown comes from a stored
// result. Nothing here starts work on its own: the caller starts a run only
// after the researcher presses its Run button.

import { maybeGunzip } from "./microbiome-zip.js";

// The Worker refuses a larger JSON request (MAX_REQUEST_BODY_CHARS).
export const MAX_MICROBIOME_REQUEST_CHARS = 128 * 1024;
export const EXAMPLE_DATASET = "moving-pictures-2026.10";
const MICROBIOME = "/api/ai/workflows/microbiome";
const RUN_ID = /^job_[0-9a-f]{16}$/;
const WAITING_OPS = ["poll_current_job", "prepare_demux_import", "poll_biom_conversion", "classifier_wait"];

export const MICROBIOME_STEPS = Object.freeze({
  import_reads: "Send files to Galaxy", demux: "Assign reads to samples", qc_summary: "Check read quality",
  dada2_denoise: "Find sequence variants (DADA2)", taxonomy: "Identify bacteria (SILVA)",
  composition: "Summarize composition", alpha_diversity: "Diversity within samples",
  beta_diversity: "Differences between samples", pcoa: "PCoA", ordination: "PCoA plot", report: "Build report"
});

async function call(fetchImpl, url, body) {
  const response = await fetchImpl(url, {
    method: body === undefined ? "GET" : "POST", credentials: "same-origin",
    headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const payload = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body: payload && typeof payload === "object" ? payload : {} };
}

function errorFrom(result, fallback) {
  const error = new Error(typeof result.body.error === "string" && result.body.error
    ? result.body.error.slice(0, 400) : `${fallback} (${result.status}).`);
  error.status = result.status;
  return error;
}

// ------------------------------------------------------------ attached files

/** Sort attached files into reads, barcodes and sample metadata. */
export async function readMicrobiomeFiles(files) {
  const fastq = [];
  const found = {};
  for (const file of [...(files ?? [])]) {
    const name = String(file?.name ?? "");
    if (!name || file.size > 8 * 1024 * 1024) continue;
    if (/\.(?:fastq|fq)(?:\.gz)?$/i.test(name)) {
      try {
        fastq.push({ name, text: new TextDecoder().decode(await maybeGunzip(new Uint8Array(await file.arrayBuffer()))) });
      } catch { /* an unreadable archive is reported by the attachment list */ }
    } else if (/\.(?:tsv|txt)$/i.test(name)) {
      const text = await file.text();
      if (/^#?\s*(?:sample[-_ ]?(?:id|name)|id)\t/i.test(text.replace(/^\uFEFF/, "").trimStart())) found.metadata = { name, text };
    }
  }
  const readLength = (item) => (item.text.split(/\r?\n/, 2)[1] ?? "").trim().length;
  if (fastq.length === 1) found[/barcode|index/i.test(fastq[0].name) || readLength(fastq[0]) <= 20 ? "barcodes" : "reads"] = fastq[0];
  if (fastq.length === 2) {
    const named = fastq.findIndex((item) => /barcode|index/i.test(item.name));
    const barcodes = named >= 0 ? named : Number(readLength(fastq[1]) < readLength(fastq[0]));
    found.barcodes = fastq[barcodes];
    found.reads = fastq[1 - barcodes];
  }
  return found;
}

export const missingMicrobiomeFiles = (inputs) => [["reads", "reads (FASTQ)"], ["barcodes", "barcodes (FASTQ)"],
  ["metadata", "sample metadata (TSV)"]].filter(([key]) => !inputs?.[key]?.text).map(([, label]) => label);

export function microbiomePayload(inputs, objective = "Characterize microbial community composition and diversity") {
  if (inputs === EXAMPLE_DATASET) return { public_dataset: EXAMPLE_DATASET, objective };
  return { reads_text: inputs.reads.text, barcodes_text: inputs.barcodes.text, metadata_text: inputs.metadata.text,
    reads_filename: inputs.reads.name, barcodes_filename: inputs.barcodes.name,
    metadata_filename: inputs.metadata.name, objective };
}

// --------------------------------------------------------------- microbiome

/** Check, approve and start one run. The caller's click is the approval. */
export async function startMicrobiomeRun(payload, { fetchImpl = globalThis.fetch, retryFailed = false } = {}) {
  const size = JSON.stringify(payload).length;
  if (size > MAX_MICROBIOME_REQUEST_CHARS) {
    throw new Error(`These files are ${Math.ceil(size / 1024)} KB together; this platform accepts up to `
      + `${MAX_MICROBIOME_REQUEST_CHARS / 1024} KB per run. Nothing was sent.`);
  }
  const plan = await call(fetchImpl, `${MICROBIOME}/plan`, payload);
  if (plan.body.validation?.status !== "pass") {
    const reasons = (plan.body.validation?.errors ?? []).map(String).slice(0, 4).join(" ");
    throw reasons ? new Error(`The files did not pass the input check: ${reasons} Nothing was sent to Galaxy.`)
      : errorFrom(plan, "The files could not be checked");
  }
  const consent = await call(fetchImpl, `${MICROBIOME}/consent`, payload);
  const consentId = consent.body.consent?.id ?? consent.body.consent?.token;
  if (!consent.ok || !consentId) throw errorFrom(consent, "The run could not be approved; nothing was sent");
  const run = await call(fetchImpl, `${MICROBIOME}/run`, { ...payload, approval: true, consent_id: consentId,
    ...(retryFailed ? { retry_failed: true } : {}) });
  if (!run.ok || !RUN_ID.test(String(run.body.run_id ?? ""))) throw errorFrom(run, "The run was not started");
  // The same files failed before and nothing new was sent; only another click
  // asks for a new run.
  if (run.body.deduped && run.body.status === "failed") {
    return { state: "failed", run_id: run.body.run_id, retry: true,
      message: "These files were run before and that run failed. Nothing new was sent." };
  }
  return { state: "running", run_id: run.body.run_id, reopened: run.body.deduped === true, steps: [], next_check_at: 0 };
}

/** Do the run's next piece of work, then read its state. */
export async function stepMicrobiomeRun(run, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (!RUN_ID.test(String(run?.run_id ?? ""))) throw new Error("The run reference is invalid.");
  if (!run.reopened) {
    const advanced = await call(fetchImpl, `${MICROBIOME}/advance`, { run_id: run.run_id, approved: true });
    if (!advanced.ok && !advanced.body.retryable) throw errorFrom(advanced, "The run could not continue");
  }
  const query = `?run_id=${encodeURIComponent(run.run_id)}`;
  const status = await call(fetchImpl, `${MICROBIOME}/status${query}`);
  if (!status.ok) throw errorFrom(status, "The run status could not be read");
  const { body } = status;
  const next = { state: "running", run_id: run.run_id, steps: (body.steps ?? []).map((step) => ({ id: step.step_id, status: step.status })),
    next_check_at: now() + (WAITING_OPS.includes(body.next_operation) ? 15000 : 1500) };
  if (body.status === "failed") {
    const reason = body.errors?.at(-1)?.reason;
    return { ...next, state: "failed", retry: true, message: typeof reason === "string" ? reason.slice(0, 400) : "Galaxy reported a failed step." };
  }
  if (body.status !== "succeeded") return next;
  const result = await call(fetchImpl, `${MICROBIOME}/result${query}`);
  if (!result.ok) throw errorFrom(result, "The finished result could not be read");
  return { ...next, state: "succeeded", result: compactMicrobiomeResult(result.body) };
}

const finite = (value) => (Number.isFinite(value) ? value : null);

/** The parts of a stored result that the chat shows; nothing is computed. */
export function compactMicrobiomeResult(result) {
  const samples = result?.composition?.available === false ? [] : result?.composition?.samples ?? [];
  const alpha = result?.alpha?.available === false ? [] : result?.alpha?.samples ?? [];
  const pcoa = result?.pcoa?.available === false ? null : result?.pcoa;
  return {
    samples: finite(result?.asv?.sample_count), variants: finite(result?.asv?.feature_count),
    reads: finite(result?.asv?.total_assignable_reads),
    rarefied_to: finite(result?.rarefaction?.applied?.depth),
    composition: samples.slice(0, 40).map((sample) => ({ sample: sample.sample_id,
      top: (sample.taxa ?? []).slice(0, 4).map((taxon) => `${taxon.taxon} ${(100 * taxon.fraction).toFixed(1)}%`) })),
    alpha: alpha.slice(0, 40).map((sample) => ({ sample: sample.sample_id, observed: finite(sample.observed_features), shannon: finite(sample.shannon) })),
    pcoa: (pcoa?.coordinates ?? []).slice(0, 24).map((item) => ({ label: item.sample_id, x: item.values?.PC1, y: item.values?.PC2 }))
      .filter((item) => Number.isFinite(item.x) && Number.isFinite(item.y)),
    unavailable: (result?.unavailable_reasons ?? []).map((reason) => String(reason).slice(0, 240)).slice(0, 8)
  };
}

/** Text for the model: stored numbers only, no reads, barcodes or metadata. */
export function microbiomeSummaryText(result) {
  return ["Explain these stored numbers to the researcher in plain words. Use only the numbers below, make no claim of statistical significance, and name anything that is missing.",
    `Samples: ${result.samples ?? "not available"}; sequence variants: ${result.variants ?? "not available"}; assigned reads: ${result.reads ?? "not available"}`,
    `Counts were rarefied to: ${result.rarefied_to ?? "not rarefied"} reads per sample`,
    ...result.composition.map((item) => `Phyla in ${item.sample}: ${item.top.join(", ")}`),
    ...result.alpha.map((item) => `Diversity in ${item.sample}: ${item.observed ?? "?"} observed variants, Shannon ${item.shannon ?? "?"}`),
    ...result.unavailable.map((reason) => `Missing: ${reason}`)].join("\n").slice(0, 6000);
}

// ------------------------------------------------------------------ protein

/** Look up published InterPro matches for a pasted protein FASTA. */
export async function runProteinAnnotation({ fasta, filename = "protein.fasta" }, { fetchImpl = globalThis.fetch } = {}) {
  const result = await call(fetchImpl, "/api/ai/workflows/protein/annotate", { mode: "fasta", fasta_text: fasta,
    filename, objective: "Annotate protein families, domains and sites", route: "precomputed" });
  if (!result.ok || result.body.status !== "succeeded") throw errorFrom(result, "The annotation did not complete");
  return { state: "succeeded", run_id: RUN_ID.test(String(result.body.run_id ?? "")) ? result.body.run_id : null,
    proteins: (result.body.proteins ?? []).slice(0, 20).map((protein) => ({
      id: String(protein.id ?? "protein").slice(0, 100), length: finite(protein.length),
      features: protein.annotation?.features?.length ?? 0,
      entries: (protein.annotation?.entries ?? []).slice(0, 15).map((entry) => ({
        accession: entry.accession, type: entry.type,
        name: `${entry.description || entry.name}${(entry.locations ?? [])[0] ? ` (${entry.locations[0].start}–${entry.locations[0].end})` : ""}` }))
    })) };
}
