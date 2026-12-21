// POST /api/assistant/workflows/16s/run
//
// Public, explicitly-clicked 16S BLAST action from the Research Assistant.
// Reuses the existing hash/database/program-bound single-use BLAST consent
// and the same submission/audit/throttle implementation as /api/blast/submit.
// The browser never receives a consent token; a chat message alone cannot run it.

import {
  ALLOWED_DATABASE,
  ALLOWED_PROGRAM,
  BLAST_API_URL,
  DEFAULT_CONSENT_TTL_SECONDS,
  MAX_FASTA_CHARS,
  auditBlastEgress,
  errorResponse,
  hashInput,
  issueBlastConsent,
  preflightResponse,
  validateFasta
} from "../../../blast/_lib.js";
import { handleSubmit } from "../../../blast/submit.js";
import { getDb } from "../../../ai/_lib.js";
import { jsonResponse, rateLimit } from "../../../providers/_lib.js";

const MAX_BODY_CHARS = 64 * 1024;
const CHAT_CONSENT_TTL_SECONDS = Math.min(DEFAULT_CONSENT_TTL_SECONDS, 120);

function withWorkflowMetadata(response, body) {
  const mock = typeof body?.rid === "string" && body.rid.startsWith("MOCK");
  const payload = {
    ...body,
    tool_id: "workflow.16s-run",
    execution_location: body?.resumed === true || mock ? "worker" : body?.rid ? "external" : "unknown",
    execution_mode: mock ? "mock" : "real",
    transmitted: mock || body?.resumed === true ? false : (typeof body?.rid === "string" ? true : null),
    evidence: body?.resumed === true
      ? "existing public NCBI request resumed; no new egress"
      : mock
        ? "synthetic MOCK_NCBI run; no sequence was transmitted to NCBI"
        : "single-use consent was issued and the existing BLAST submit handler was invoked; submission outcome is authoritative in this response"
  };
  const headers = new Headers(response.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(payload), {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return preflightResponse(request);
  if (request.method !== "POST") {
    return errorResponse("Method not allowed. Use POST.", 405, request, { Allow: "POST, OPTIONS" });
  }

  let origin;
  try {
    origin = new URL(request.url).origin;
  } catch {
    return errorResponse("Invalid request URL.", 400, request);
  }
  if (request.headers.get("Origin") !== origin) {
    return errorResponse("A same-origin request is required before a chat workflow can be started.", 403, request, {
      "X-Assistant-Workflow-Error": "origin_not_allowed"
    });
  }

  // Best-effort per-IP abuse control; the durable, global NCBI 10-second slot
  // and the single-use D1 consent remain authoritative across Worker isolates.
  const limited = rateLimit(request, "assistant-16s-blast", 3, 60 * 60 * 1000);
  if (limited) return limited;

  const raw = await request.text();
  if (raw.length > MAX_BODY_CHARS) return errorResponse("Request body is too large.", 413, request);
  let payload;
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    return errorResponse("Request body must be valid JSON.", 400, request);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return errorResponse("Request body must be a JSON object.", 400, request);
  }
  const unsupported = Object.keys(payload).filter((key) =>
    !["fasta", "confirm_external_transfer", "rid"].includes(key));
  if (unsupported.length) return errorResponse("Unsupported request field.", 400, request);
  if (payload.confirm_external_transfer !== true) {
    return jsonResponse({
      error: "Explicit confirmation is required. No sequence was sent to NCBI.",
      code: "external_transfer_confirmation_required",
      transmitted: false
    }, 403, request, { "X-Assistant-Workflow-Error": "external_transfer_confirmation_required" });
  }

  const fasta = typeof payload.fasta === "string" ? payload.fasta : "";
  const validation = validateFasta(fasta);
  if (!validation.valid) return errorResponse(validation.error, 400, request);
  if (fasta.length > MAX_FASTA_CHARS) {
    return errorResponse("This in-chat 16S BLAST route is limited to " + MAX_FASTA_CHARS + " characters.", 400, request);
  }

  // Resume is strictly read-only: handleSubmit first resolves the public
  // NULL-owner RID and verifies the exact sequence hash before returning it.
  const submitPayload = {
    fasta,
    database: ALLOWED_DATABASE,
    program: ALLOWED_PROGRAM
  };
  if (payload.rid !== undefined && payload.rid !== null && payload.rid !== "") {
    if (typeof payload.rid !== "string" || payload.rid.length > 64) {
      return errorResponse("Invalid request ID.", 400, request);
    }
    submitPayload.rid = payload.rid;
    const resumeRequest = new Request(new URL("/api/blast/submit", request.url), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(submitPayload)
    });
    const resumed = await handleSubmit(resumeRequest, env, { principal: null });
    const body = await resumed.json().catch(() => ({}));
    return withWorkflowMetadata(resumed, body);
  }

  const db = getDb(env);
  if (!db) return errorResponse("BLAST database binding is unavailable. No request was sent to NCBI.", 503, request);

  let inputHash;
  try {
    inputHash = await hashInput(fasta);
  } catch {
    return errorResponse("The sequence fingerprint could not be created. No request was sent to NCBI.", 503, request);
  }

  let consentToken;
  try {
    consentToken = await issueBlastConsent(db, {
      inputHash,
      database: ALLOWED_DATABASE,
      program: ALLOWED_PROGRAM,
      granted: true,
      ttlSeconds: CHAT_CONSENT_TTL_SECONDS,
      owner: null
    });
  } catch {
    return errorResponse("A scoped NCBI consent could not be recorded. No request was sent.", 503, request);
  }

  // Record that the user took the explicit in-chat transfer action before
  // calling the existing submit handler. Store only the hash and metadata.
  try {
    await auditBlastEgress(db, {
      actor: "browser",
      action: "assistant_chat_blast_consent_issued",
      target: BLAST_API_URL,
      detail: {
        input_hash: inputHash,
        database: ALLOWED_DATABASE,
        program: ALLOWED_PROGRAM,
        payload_bytes: new TextEncoder().encode(fasta).length,
        consent_ttl_seconds: CHAT_CONSENT_TTL_SECONDS,
        grant_source: "explicit_in_chat_action"
      },
      timestamp: new Date().toISOString()
    });
  } catch {
    return errorResponse("The consent audit could not be written. No request was sent to NCBI.", 503, request);
  }

  submitPayload.consent_token = consentToken;
  const submitRequest = new Request(new URL("/api/blast/submit", request.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(submitPayload)
  });
  // This exported handler is the same single-use-consent, global-throttle,
  // append-only egress-audited implementation used by the protected BLAST UI.
  // Do not call fetch/NCBI directly from the assistant route.
  const submitted = await handleSubmit(submitRequest, env, { principal: null });
  const body = await submitted.json().catch(() => ({}));
  return withWorkflowMetadata(submitted, body);
}
