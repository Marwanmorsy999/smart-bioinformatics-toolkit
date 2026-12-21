// EMBL-EBI Job Dispatcher MAFFT adapter — submit, poll and retrieve a real
// multiple sequence alignment. Documented service:
// https://www.ebi.ac.uk/Tools/services/rest/mafft
// EBI requires a contact email on submission. The operator supplies one via
// EBI_TOOL_EMAIL (or EXTERNAL_CONTACT_EMAIL). Without it the submit tool fails
// closed with an explicit configuration requirement; nothing is fabricated.
// Submission is explicit: confirm_external_transfer must be true, and the
// result discloses the destination before any bytes leave the platform.

import {
  ExternalServiceError, assertInput, clampInt, firstString, nowIso,
  requestExternal, safeString
} from "./contract.js";

export const SERVICE_ID = "ebi_mafft";
const BASE_URL = "https://www.ebi.ac.uk/Tools/services/rest/mafft";
const FASTA_MAX_CHARS = 256 * 1024;
const ALIGNMENT_MAX_CHARS = 4_000_000;

function detectSequenceType(fasta) {
  const sequence = fasta.split(/\r?\n/).filter((line) => line && !line.startsWith(">"))
    .join("").replace(/\s/g, "").toUpperCase();
  if (!sequence) return "dna";
  const nucleotides = sequence.replace(/[ACGTUNRYKMSWBDHV-]/g, "").length;
  const amino = sequence.replace(/[ACDEFGHIKLMNPQRSTVWYBJZXUO*-]/g, "").length;
  if (nucleotides === 0) return "dna";
  if (amino === 0) return "protein";
  return "protein";
}

export function createEbiMafftAdapter(env = {}) {
  const disabled = env?.EXTERNAL_EBI_ENABLED === "false";
  const contactEmail = safeString(env?.EBI_TOOL_EMAIL ?? env?.EXTERNAL_CONTACT_EMAIL, 200);
  const timeoutMs = clampInt(env?.EXTERNAL_HTTP_TIMEOUT_MS, { fallback: 20000, min: 1000, max: 60000 });

  function fetcher(deps = {}) {
    if (typeof deps.fetch === "function") return deps.fetch;
    if (typeof env?.FETCH_IMPL === "function") return env.FETCH_IMPL;
    return globalThis.fetch;
  }

  async function submit(args = {}, deps = {}) {
    const fasta = typeof args.fasta_text === "string" ? args.fasta_text : "";
    assertInput(fasta.trim().length > 0, {
      service: SERVICE_ID, tool: "alignment.mafft", message: "Provide a multi-record FASTA sequence text."
    });
    assertInput(fasta.length <= FASTA_MAX_CHARS, {
      service: SERVICE_ID, tool: "alignment.mafft",
      message: `The inline FASTA exceeds the ${FASTA_MAX_CHARS} character transfer ceiling for the EBI job interface.`
    });
    const records = (fasta.match(/^\s*>/gm) ?? []).length;
    assertInput(records >= 2, {
      service: SERVICE_ID, tool: "alignment.mafft", message: "MAFFT needs at least two FASTA records."
    });
    const email = firstString(args.email, contactEmail);
    assertInput(Boolean(email) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), {
      service: SERVICE_ID, tool: "alignment.mafft", code: "configuration_required",
      message: "EMBL-EBI requires a contact email. The operator must configure EBI_TOOL_EMAIL, or pass a valid email."
    });
    if (args.confirm_external_transfer !== true) {
      return {
        consent_required: true,
        submitted: false,
        destination: "EMBL-EBI Job Dispatcher (https://www.ebi.ac.uk/Tools/services/rest/mafft)",
        data_transferred: `${records} FASTA record(s) would be sent to EMBL-EBI for MAFFT alignment.`,
        next_step: "Call alignment.mafft again with confirm_external_transfer=true to submit this exact FASTA to EMBL-EBI.",
        provenance: { service: SERVICE_ID, source: "EMBL-EBI Job Dispatcher", retrieved_at: nowIso(deps.now) }
      };
    }
    const stype = args.stype === "protein" ? "protein" : args.stype === "dna" ? "dna" : detectSequenceType(fasta);
    const payload = new URLSearchParams({ email, stype, sequence: fasta }).toString();
    const { text: jobId } = await requestExternal({
      service: SERVICE_ID, tool: "alignment.mafft", fetcher: fetcher(deps), url: `${BASE_URL}/run`,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "text/plain" },
      body: payload, timeoutMs, attempts: 1, signal: deps.signal, responseType: "text", maxBytes: 4096
    });
    const id = safeString(jobId, 120);
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) {
      throw new ExternalServiceError({
        service: SERVICE_ID, tool: "alignment.mafft", code: "malformed_response",
        message: "EMBL-EBI did not return a valid job identifier."
      });
    }
    return {
      job_id: id,
      status: "PENDING",
      submitted: true,
      stype,
      destination: "EMBL-EBI Job Dispatcher",
      poll_with: "alignment.mafft_status",
      provenance: {
        service: SERVICE_ID, source: "EMBL-EBI Job Dispatcher", url: `${BASE_URL}/run`,
        retrieved_at: nowIso(deps.now)
      }
    };
  }

  async function status(args = {}, deps = {}) {
    const jobId = safeString(args.job_id, 120);
    assertInput(/^[A-Za-z0-9_-]{1,100}$/.test(jobId), {
      service: SERVICE_ID, tool: "alignment.mafft_status", message: "Provide a valid EMBL-EBI job_id."
    });
    const { text } = await requestExternal({
      service: SERVICE_ID, tool: "alignment.mafft_status", fetcher: fetcher(deps),
      url: `${BASE_URL}/status/${encodeURIComponent(jobId)}`,
      timeoutMs, attempts: 2, signal: deps.signal, responseType: "text", maxBytes: 4096
    });
    const state = firstString(text).toUpperCase() || "UNKNOWN";
    return {
      job_id: jobId,
      status: ["PENDING", "RUNNING", "FINISHED", "ERROR", "NOT_FOUND", "FAILURE"].includes(state) ? state : "UNKNOWN",
      raw_status: safeString(state, 40),
      provenance: {
        service: SERVICE_ID, source: "EMBL-EBI Job Dispatcher",
        url: `${BASE_URL}/status/${encodeURIComponent(jobId)}`,
        retrieved_at: nowIso(deps.now)
      }
    };
  }

  async function result(args = {}, deps = {}) {
    const jobId = safeString(args.job_id, 120);
    assertInput(/^[A-Za-z0-9_-]{1,100}$/.test(jobId), {
      service: SERVICE_ID, tool: "alignment.mafft_result", message: "Provide a valid EMBL-EBI job_id."
    });
    const format = typeof args.format === "string" && ["fa", "aln-fasta", "clustal", "phy"].includes(args.format)
      ? args.format : "aln-fasta";
    const url = `${BASE_URL}/result/${encodeURIComponent(jobId)}/${encodeURIComponent(format)}`;
    const { text } = await requestExternal({
      service: SERVICE_ID, tool: "alignment.mafft_result", fetcher: fetcher(deps), url,
      timeoutMs, attempts: 1, signal: deps.signal, responseType: "text", maxBytes: ALIGNMENT_MAX_CHARS
    });
    if (!text.trim()) {
      throw new ExternalServiceError({
        service: SERVICE_ID, tool: "alignment.mafft_result", code: "not_ready",
        message: "The EMBL-EBI alignment result is empty or not ready. Poll the job status first."
      });
    }
    const alignment = text;
    return {
      job_id: jobId,
      format,
      alignment,
      characters: alignment.length,
      records: (alignment.match(/^\s*>/gm) ?? []).length || null,
      provenance: {
        service: SERVICE_ID, source: "EMBL-EBI Job Dispatcher", url,
        retrieved_at: nowIso(deps.now)
      }
    };
  }

  return {
    id: SERVICE_ID,
    name: "EMBL-EBI Job Dispatcher (MAFFT)",
    description: "Submit, poll and retrieve a real MAFFT multiple sequence alignment.",
    homepage: "https://www.ebi.ac.uk/Tools/msa/mafft/",
    availability() {
      if (disabled) return { id: SERVICE_ID, available: false, reason: "disabled_by_configuration" };
      return {
        id: SERVICE_ID,
        available: true,
        reason: null,
        authentication_required: false,
        contact_email_configured: Boolean(contactEmail),
        submit_requires_contact_email: !contactEmail
      };
    },
    tools: {
      "alignment.mafft": submit,
      "alignment.mafft_status": status,
      "alignment.mafft_result": result
    }
  };
}
