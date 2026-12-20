// GET /api/blast/status/:rid - poll a submitted RID at most once per minute.
// Real responses are parsed strictly from canonical CMD=Get QBlastInfo blocks.
// LIMITATION: blast_requests has no column for structured evidence and M7.6
// adds no migration, so safe evidence is returned in this JSON response only
// (the existing status column stores just the typed state).

import {
  BLAST_API_URL,
  BlastCryptoUnavailableError,
  buildStatusParams,
  cryptoUnavailableResponse,
  errorResponse,
  fetchUpstream,
  getRequest,
  isMock,
  isValidRid,
  jsonResponse,
  makeSubmitReservationId,
  ncbiContactThrottledResponse,
  parseQBlastStatus,
  POLL_INTERVAL_MS,
  preflightResponse,
  QBLAST_STATES,
  QBLAST_TERMINAL_STATES,
  releaseBlastSubmitSlot,
  reserveBlastSubmitSlot,
  updateStatus
} from "../_lib.js";
// Production defines only BLAST_DB; AI_DB is a test-only alias for the app
// tables, so getDb(env) falls back to BLAST_DB. Never swap the binding order.
import { getDb } from "../../ai/_lib.js";
import { authorizeBlastRequest } from "../ownership.js";

function ridFromUrl(url, segment) {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const index = parts.indexOf(segment);
    return index >= 0 ? decodeURIComponent(parts[index + 1] || "") : null;
  } catch {
    return null;
  }
}

const CACHED_MESSAGES = {
  complete: "NCBI previously reported this search as complete.",
  failed: "NCBI previously reported a failed search. No results were retrieved or fabricated.",
  error: "The previous status check could not establish the search state. No results were retrieved.",
  unavailable: "NCBI was unavailable on the previous check. The search state is unknown; no results were retrieved.",
  status_conflict: "Contradictory NCBI status evidence was previously observed. The search state is not trustworthy; no results were retrieved."
};

function typedStatusResponse(rid, status, request, extra = {}) {
  const payload = {
    status,
    state: status,
    code: extra.code ?? (status === "status_conflict" ? "status_conflict" : null),
    reason: extra.reason ?? null,
    message: extra.message ?? CACHED_MESSAGES[status] ?? "No results were retrieved.",
    terminal: typeof extra.terminal === "boolean" ? extra.terminal : QBLAST_TERMINAL_STATES.has(status),
    evidence: extra.evidence ?? { rid, from_cache: true },
    mock: false
  };
  if (extra.retryable === true) payload.retryable = true;
  return jsonResponse(payload, 200, request);
}

// A timeout, network failure or 5xx/408/429 from NCBI says nothing about the
// search itself. Keep the stored open state so a later one-minute poll can
// continue the same RID instead of permanently poisoning it as unavailable.
function isTransientProviderFailure(parsed) {
  if (parsed?.state !== QBLAST_STATES.UNAVAILABLE) return false;
  if (parsed.reason === "timeout" || parsed.reason === "network_error") return true;
  if (parsed.reason !== "http_error") return false;
  const httpStatus = Number(parsed.evidence?.http_status);
  return !Number.isFinite(httpStatus) || httpStatus === 408 || httpStatus === 429 || httpStatus >= 500;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return preflightResponse(request);
  if (request.method !== "GET") {
    return errorResponse("Method not allowed. Use GET.", 405, request, { Allow: "GET, OPTIONS" });
  }
  const rid = context.params?.rid ?? ridFromUrl(request.url, "status");
  const gate = await authorizeBlastRequest(request, env, rid);
  if (gate.response) return gate.response;
  return handleStatus(rid, request, env);
}

export async function handleStatus(rid, request, env, { now = Date.now(), fetchImpl } = {}) {
  const safeRid = typeof rid === "string" ? rid.trim() : "";
  if (!isValidRid(safeRid)) return errorResponse("Invalid request ID.", 400, request);

  const db = getDb(env);
  if (!db) return errorResponse("BLAST database binding is unavailable.", 503, request);

  let row;
  try {
    row = await getRequest(db, safeRid);
  } catch {
    return errorResponse("BLAST database is unavailable.", 503, request);
  }
  if (!row) return errorResponse(`Unknown request ID: ${safeRid}.`, 404, request);

  const lastChecked = row.last_checked_at ? Date.parse(row.last_checked_at) : NaN;
  if (Number.isFinite(lastChecked)) {
    const elapsed = now - lastChecked;
    if (elapsed < POLL_INTERVAL_MS) {
      const retryAfter = Math.max(1, Math.ceil((POLL_INTERVAL_MS - elapsed) / 1000));
      return errorResponse("Status checked too recently. Wait one minute before polling again.", 429, request, {
        "Retry-After": String(retryAfter)
      });
    }
  }

  // Mock RIDs never contact NCBI and keep the original minimal response shape.
  if (isMock(env)) {
    try {
      await updateStatus(db, safeRid, "complete", new Date(now).toISOString());
    } catch {
      return errorResponse("Could not update the BLAST request.", 500, request);
    }
    return jsonResponse({ status: "complete" }, 200, request);
  }

  // Terminal jobs are never polled again: no provider contact, but advance
  // the read gate so repeated status reads cannot spam the Worker.
  if (QBLAST_TERMINAL_STATES.has(row.status)) {
    try {
      await updateStatus(db, safeRid, row.status, new Date(now).toISOString());
    } catch {
      return errorResponse("Could not update the BLAST request.", 500, request);
    }
    return typedStatusResponse(safeRid, row.status, request);
  }

  // Share one atomic ten-second contact slot across submissions, status
  // checks and result retrievals. The per-RID one-minute poll gate above stays
  // in force as an additional, stricter limit for repeated checks of one RID.
  let reservationId = null;
  try {
    reservationId = makeSubmitReservationId();
    const reservation = await reserveBlastSubmitSlot(db, { reservationId, now });
    if (!reservation.reserved) {
      return ncbiContactThrottledResponse(request, reservation.retryAfterSeconds, { command: "Get" });
    }
  } catch (error) {
    if (error instanceof BlastCryptoUnavailableError) return cryptoUnavailableResponse(request);
    return errorResponse("The NCBI contact throttle is unavailable. No request was sent.", 503, request);
  }

  // Commit the per-RID poll timestamp before provider egress. If the Worker
  // times out after sending the request, the same RID remains gated for one
  // minute and cannot be polled again as an automatic retry.
  try {
    await updateStatus(db, safeRid, row.status, new Date(now).toISOString());
  } catch {
    try { await releaseBlastSubmitSlot(db, reservationId); } catch { /* keep fail-closed */ }
    return errorResponse("Could not reserve the per-RID poll timestamp. No request was sent.", 503, request);
  }

  const url = `${BLAST_API_URL}?${buildStatusParams(safeRid, env).toString()}`;
  const response = await fetchUpstream(url, { fetchImpl });
  // Production always re-verifies the canonical CMD=Get body; only structured
  // QBlastInfo evidence counts and contradictory status is typed status_conflict.
  const parsed = parseQBlastStatus(response.body, {
    rid: safeRid,
    httpStatus: response.httpStatus,
    at: now,
    errorCode: response.errorCode,
    mode: "canonical"
  });

  const transient = isTransientProviderFailure(parsed);
  try {
    await updateStatus(db, safeRid, transient ? row.status : parsed.state, new Date(now).toISOString());
  } catch {
    return errorResponse("Could not update the BLAST request.", 500, request);
  }
  if (transient) {
    return typedStatusResponse(safeRid, parsed.state, request, {
      ...parsed,
      terminal: false,
      retryable: true,
      code: "provider_temporarily_unavailable",
      message: `${parsed.message} The search remains open and the next status check can retry.`
    });
  }
  return typedStatusResponse(safeRid, parsed.state, request, parsed);
}
