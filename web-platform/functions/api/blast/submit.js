// POST /api/blast/submit - validate a FASTA job and queue a remote BLAST search.

import {
  BLAST_API_URL,
  BlastCryptoUnavailableError,
  auditBlastEgress,
  buildPutDiagnosticDetail,
  buildPutParams,
  classifyPutResponse,
  consentErrorResponse,
  consumeBlastConsent,
  cryptoUnavailableResponse,
  errorResponse,
  fetchPutUpstream,
  finalizeBlastAudit,
  getRequest,
  hashInput,
  insertRequest,
  isMock,
  isValidRid,
  jsonResponse,
  makeSubmitReservationId,
  mockRid,
  NCBI_SUBMIT_LIMIT,
  NCBI_SUBMIT_WINDOW_MS,
  preflightResponse,
  releaseBlastSubmitSlot,
  reserveBlastSubmitSlot,
  resolveBlastConsent,
  SUBMISSION_UNKNOWN_CODE,
  throttledResponse,
  validateDatabase,
  validateFasta,
  validateProgram,
  SQL as BLAST_SQL
} from "./_lib.js";
// Production defines only BLAST_DB; AI_DB is a test-only alias for the app
// tables, so getDb(env) falls back to BLAST_DB. Never swap the binding order.
import { getDb, getRow } from "../ai/_lib.js";
import { requireBlastHuman } from "./ownership.js";

const MAX_BODY_CHARS = 64 * 1024;

// Neutral failure: an unknown RID and a foreign RID are indistinguishable.
function notFound(request) {
  return jsonResponse({ error: "Not found.", code: "not_found" }, 404, request);
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return preflightResponse(request);
  if (request.method !== "POST") {
    return errorResponse("Method not allowed. Use POST.", 405, request, { Allow: "POST, OPTIONS" });
  }
  const gate = await requireBlastHuman(request, env);
  if (gate.response) return gate.response;
  return handleSubmit(request, env, { principal: gate.principal });
}

export async function handleSubmit(request, env, { now = Date.now(), principal = null } = {}) {
  // Only a server-verified principal can own a submission. Legacy direct-call
  // tests pass no principal and keep their NULL-owner behaviour.
  const owner = principal?.owner ?? null;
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
  if (!globalThis.crypto?.subtle || typeof globalThis.crypto?.getRandomValues !== "function") {
    return cryptoUnavailableResponse(request);
  }

  const fasta = payload.fasta ?? payload.sequence ?? payload.query;
  const fastaCheck = validateFasta(fasta);
  if (!fastaCheck.valid) return errorResponse(fastaCheck.error, 400, request);
  const databaseCheck = validateDatabase(payload.database);
  if (!databaseCheck.valid) return errorResponse(databaseCheck.error, 400, request);
  const programCheck = validateProgram(payload.program);
  if (!programCheck.valid) return errorResponse(programCheck.error, 400, request);

  const db = getDb(env);
  if (!db) return errorResponse("BLAST database binding is unavailable.", 503, request);

  const inputHash = await hashInput(fasta);
  const mock = isMock(env);

  // MOCK RIDs are deterministic from the FASTA hash. Before consent is even
  // resolved (so a rejected caller's single-use token stays unused), refuse to
  // reuse a RID that already belongs to another principal. This prevents an
  // identical-FASTA resubmission from stealing a job or its cached result.
  if (mock && principal) {
    let prospective;
    try {
      prospective = await getRow(db, BLAST_SQL.selectOwnershipByRid, [mockRid(inputHash)]);
    } catch {
      return errorResponse("BLAST database is unavailable.", 503, request);
    }
    if (prospective && (prospective.owner ?? null) !== owner) return notFound(request);
  }

  // Resume-by-RID is a read-only path. When a browser refresh repeats a submit
  // with a RID it already holds, return that job without another egress and
  // without consuming the (still unused) consent token. The RID is untrusted:
  // identity is checked with a METADATA-only projection BEFORE the full row
  // (which includes result_tsv) is read, and the hash must still match.
  if (payload.rid !== undefined && payload.rid !== null && payload.rid !== "") {
    if (!isValidRid(payload.rid)) return errorResponse("Invalid request ID.", 400, request);
    // Resolve ownership before reading the full row for EVERY caller,
    // including anonymous callers. A public RID (NULL owner) may be resumed
    // without login; a guessed private RID must never reach result_tsv.
    let stored;
    try {
      stored = await getRow(db, BLAST_SQL.selectOwnershipByRid, [payload.rid]);
    } catch {
      return errorResponse("BLAST database is unavailable.", 503, request);
    }
    if (!stored || (stored.owner ?? null) !== owner) return notFound(request);
    let existing;
    try {
      existing = await getRequest(db, payload.rid);
    } catch {
      return errorResponse("BLAST database is unavailable.", 503, request);
    }
    if (!existing || existing.input_hash !== inputHash) {
      return errorResponse("The request ID does not match this FASTA.", 409, request);
    }
    return jsonResponse({ rid: existing.rid, status: existing.status, resumed: true }, 200, request);
  }

  // Fail-closed consent preflight applies in mock and real mode. Resolve first
  // so malformed/expired/mismatched tokens cannot consume the global NCBI slot.
  const consent = await resolveBlastConsent(db, payload.consent_token, {
    inputHash,
    database: payload.database,
    program: payload.program,
    owner,
    now
  });
  if (!consent.valid) return consentErrorResponse(consent.code, request);

  // NCBI's BLAST URL API requires no more than one server contact every ten
  // seconds. Reserve one global D1 slot atomically, after consent preflight but
  // before the token claim. A throttled request leaves its one-use consent
  // untouched; concurrent Workers cannot both reserve the same interval.
  let submitReservationId = null;
  let submitWindowMs = NCBI_SUBMIT_WINDOW_MS;
  if (!mock) {
    try {
      const configuredWindow = Number(env?.NCBI_SUBMIT_WINDOW_MS);
      submitWindowMs = Number.isFinite(configuredWindow)
        ? Math.max(NCBI_SUBMIT_WINDOW_MS, Math.floor(configuredWindow))
        : NCBI_SUBMIT_WINDOW_MS;
      submitReservationId = makeSubmitReservationId();
      const reservation = await reserveBlastSubmitSlot(db, {
        reservationId: submitReservationId,
        now,
        windowMs: submitWindowMs
      });
      if (!reservation.reserved) {
        return throttledResponse(request, reservation.retryAfterSeconds, {
          limit: NCBI_SUBMIT_LIMIT,
          windowMs: submitWindowMs
        });
      }
    } catch (error) {
      if (error instanceof BlastCryptoUnavailableError) return cryptoUnavailableResponse(request);
      return errorResponse("The NCBI submission throttle is unavailable. No request was sent.", 503, request);
    }
  }

  // Claim (burn) the token BEFORE any external call. The single UPDATE enforces
  // expiry, grant, hash, database, program and unused state atomically; exactly
  // one caller can claim one token. If another request won the same token race,
  // release only this request's not-yet-used rate slot. Once consent is claimed,
  // the rate slot is never released, including timeout/ambiguous provider outcomes.
  try {
    const claimed = await consumeBlastConsent(db, {
      token: payload.consent_token,
      inputHash,
      database: payload.database,
      program: payload.program,
      owner,
      now
    });
    if (!claimed) {
      if (submitReservationId) {
        try { await releaseBlastSubmitSlot(db, submitReservationId); } catch { /* fail closed */ }
      }
      return consentErrorResponse("consent_used", request);
    }
  } catch {
    // A D1 write can be ambiguous: the atomic claim may have committed even
    // when its response failed. Keep the slot reserved for the full interval;
    // releasing it here could allow a second NCBI contact inside ten seconds.
    return errorResponse("Could not confirm the consent claim. The NCBI submission slot remains reserved briefly; no automatic retry was made.", 500, request);
  }

  const createdAt = new Date(now).toISOString();
  const egressDetail = {
    actor: "browser",
    action: "blast_egress",
    target: BLAST_API_URL,
    input_hash: inputHash,
    database: payload.database,
    program: payload.program,
    payload_bytes: new TextEncoder().encode(fasta).length,
    hash_bytes: inputHash.length / 2,
    mock,
    transmitted: !mock,
    success: null,
    status: "pending",
    rtoe: null
  };
  let auditId;
  try {
    auditId = await auditBlastEgress(db, {
      actor: "browser",
      target: BLAST_API_URL,
      detail: egressDetail,
      timestamp: createdAt
    });
  } catch (error) {
    // No NCBI fetch has started yet, so releasing this caller's reservation
    // cannot permit an extra server contact inside the usage window.
    if (submitReservationId) {
      try { await releaseBlastSubmitSlot(db, submitReservationId); } catch { /* fail closed */ }
    }
    if (error instanceof BlastCryptoUnavailableError) return cryptoUnavailableResponse(request);
    return errorResponse("Could not record BLAST egress audit.", 500, request);
  }

  // One audited egress attempt. The pending row above is written first, so a
  // failure here still leaves an append-only record of the attempted action.
  // RTOE (estimated seconds to completion) is captured when NCBI returns it;
  // no sequence value is read, audited or returned. Nothing new is stored in D1.
  // An ambiguous response is NEVER auto-retried: a job may already exist at
  // NCBI, so only a valid RID can authorise a blast_requests insert.
  let rid = null;
  let rtoe = null;
  let failure = null;
  let transport = null;
  let parsed = null;
  if (mock) {
    rid = mockRid(inputHash);
  } else {
    try {
      const url = `${BLAST_API_URL}?${buildPutParams(fasta, env).toString()}`;
      transport = await fetchPutUpstream(url);
      parsed = classifyPutResponse(transport.body, {
        httpStatus: transport.httpStatus,
        contentType: transport.contentType,
        errorCode: transport.errorCode
      });
      if (parsed.accepted) {
        rid = parsed.rid;
        rtoe = Number.isFinite(parsed.rtoe) ? parsed.rtoe : null;
      } else {
        // Non-2xx means the provider signalled an error. A 2xx with no valid
        // RID is the honest ambiguous state: transmitted, no job id available.
        failure = transport.ok ? SUBMISSION_UNKNOWN_CODE : "ncbi_error";
      }
    } catch {
      // Unexpected local failure: never invent a RID or store a job.
      failure = "ncbi_error";
    }
  }
  const captureDiagnostics = Boolean(transport && parsed && (!parsed.accepted || parsed.ambiguous));
  let diagnosticDetail = null;
  if (captureDiagnostics) {
    try {
      diagnosticDetail = await buildPutDiagnosticDetail({
        transport,
        parsed,
        attemptId: auditId,
        at: createdAt
      });
    } catch {
      // Diagnostics are best-effort; the pending audit row is already durable.
    }
  }
  try {
    await finalizeBlastAudit(db, auditId, {
      ...egressDetail,
      success: failure === null,
      status: failure === null ? "succeeded" : (failure === SUBMISSION_UNKNOWN_CODE ? SUBMISSION_UNKNOWN_CODE : "failed"),
      error: failure,
      rid: failure === null ? rid : null,
      rtoe: failure === null ? rtoe : null,
      ...(diagnosticDetail ? { diagnostics: diagnosticDetail } : {})
    });
  } catch {
    // The pending audit row already holds the hash, target and byte counts.
  }
  if (failure) {
    // Only claim diagnostics were recorded when the detail really exists.
    const diagnosticsNote = diagnosticDetail ? " Diagnostic details were recorded for support." : "";
    if (failure === SUBMISSION_UNKNOWN_CODE) {
      return jsonResponse({
        error: "NCBI did not return a request ID. The platform cannot confirm whether a job was created, so no job can be tracked and no result was invented. The single-use consent was consumed and no automatic retry was made." + diagnosticsNote,
        code: SUBMISSION_UNKNOWN_CODE,
        transmitted: true,
        rid: null,
        diagnostics_available: Boolean(diagnosticDetail)
      }, 502, request);
    }
    return jsonResponse({
      error: "Could not submit the search to NCBI.",
      code: "ncbi_error",
      // A received HTTP response (including 429/5xx) proves transmission. A
      // timeout/network error does NOT: transmission stays unknown (null),
      // never overclaimed as true.
      transmitted: transport && Number.isFinite(transport.httpStatus) ? true : null,
      rid: null,
      diagnostics_available: Boolean(diagnosticDetail)
    }, 502, request);
  }

  const row = {
    rid,
    status: "queued",
    created_at: createdAt,
    last_checked_at: null,
    input_hash: inputHash,
    result_tsv: null,
    owner
  };
  // Last-line defence for provider-issued RIDs (unknown until after egress):
  // re-resolve ownership immediately before the write. Ownership itself is
  // immutable in the upsert; a foreign row is never modified or overwritten.
  if (principal && rid) {
    let stored;
    try {
      stored = await getRow(db, BLAST_SQL.selectOwnershipByRid, [rid]);
    } catch {
      return errorResponse("BLAST database is unavailable.", 503, request);
    }
    if (stored && (stored.owner ?? null) !== owner) return notFound(request);
  }
  try {
    await insertRequest(db, row); // upsert: a repeat of the same FASTA resets state, never owner
  } catch {
    return errorResponse("Could not store the BLAST request.", 500, request);
  }

  // The token was already claimed before egress; nothing can un-burn it here.

  // Real NCBI branch reports RTOE when the provider returned it (numeric
  // seconds, may be null); the labelled mock branch keeps its minimal shape.
  if (mock) return jsonResponse({ rid, status: "queued" }, 200, request);
  return jsonResponse({ rid, status: "queued", rtoe }, 200, request);
}