// POST /api/artifacts/upload-url - issue a short-lived signed upload ticket.
// M7.15: require an authenticated principal; verify the dataset exists and is
// owned by the principal (and its project); enforce a bounded per-owner
// upload/storage quota; bind `owner`. No file bytes touch this endpoint; the
// client uploads directly to the signed Worker URL, which streams into the
// private R2 bucket. R2 remains unprovisioned; a store error fails closed.

import {
  jsonResponse, errorResponse, requireMethod, readJsonBody,
  providerPayload, safeString, isPublicId, getStore
} from "./_lib.js";
import { getDb, getRow, insertRow, makeId, nowIso } from "../ai/_lib.js";
import { PROVIDER_SQL, verifyOwnedDataset } from "../providers/_lib.js";
import { requirePrincipal, isAuthUnconfigured, authErrorResponse } from "../auth/_lib.js";

// Bounded per-owner quota. Env overrides; conservative defaults. Counts
// provider_artifacts(owner, status='stored') + artifact_upload_ledger(owner,
// status='pending'). Fail closed on any store error.
const DEFAULT_MAX_OWNER_UPLOADS = 1000;
const DEFAULT_MAX_OWNER_ARTIFACT_BYTES = 1024 * 1024 * 1024; // 1 GiB

function maxOwnerUploads(env) {
  const n = Number(env?.MAX_OWNER_UPLOADS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_OWNER_UPLOADS;
}
function maxOwnerArtifactBytes(env) {
  const n = Number(env?.MAX_OWNER_ARTIFACT_BYTES);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_OWNER_ARTIFACT_BYTES;
}

export async function onRequest(context) {
  const denied = requireMethod(context.request, "POST", "POST");
  if (denied) return denied;
  const { env, request } = context;

  // M7.15: no anonymous; no cross-user dataset. Reject 401; 503 if a human
  // cookie is presented but auth is not configured.
  const principal = await requirePrincipal(request, env);
  if (isAuthUnconfigured(principal)) return authErrorResponse(request, principal);
  if (!principal) return errorResponse("Authentication required.", 401, request);

  const { payload, error } = await readJsonBody(request);
  if (error) return errorResponse(error, 400, request);

  const datasetId = safeString(payload.dataset_id, 100);
  if (!isPublicId(datasetId)) return errorResponse("Invalid dataset_id.", 400, request);

  const db = getDb(env);
  if (!db) return errorResponse("D1 binding is unavailable.", 503, request);

  // dataset exists + owned by principal + project owned by principal.
  const owned = await verifyOwnedDataset(db, datasetId, principal.owner);
  if (owned.error) return errorResponse(owned.error, owned.error.includes("not owned") ? 403 : 404, request);

  const sizeBytes = Number(payload.size_bytes);
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) return errorResponse("size_bytes must be a positive integer.", 400, request);

  // ---- bounded per-owner quota (fail closed on store error) ---------------
  let storedCount, storedBytes, pendingCount, pendingBytes;
  try {
    storedCount = Number((await getRow(db, PROVIDER_SQL.countOwnerStoredArtifacts, [principal.owner]))?.n ?? 0);
    storedBytes = Number((await getRow(db, PROVIDER_SQL.sumOwnerStoredArtifactBytes, [principal.owner]))?.n ?? 0);
    pendingCount = Number((await getRow(db, PROVIDER_SQL.countOwnerPendingUploads, [principal.owner]))?.n ?? 0);
    pendingBytes = Number((await getRow(db, PROVIDER_SQL.sumOwnerPendingUploadBytes, [principal.owner]))?.n ?? 0);
  } catch {
    return errorResponse("Artifact quota store is unavailable; upload is fail-closed.", 503, request);
  }

  const maxUploads = maxOwnerUploads(env);
  const maxBytes = maxOwnerArtifactBytes(env);
  if (storedCount + pendingCount + 1 > maxUploads) {
    return errorResponse("Per-owner upload quota exceeded.", 429, request, { "X-Quota": "MAX_OWNER_UPLOADS" });
  }
  if (storedBytes + pendingBytes + sizeBytes > maxBytes) {
    return errorResponse("Per-owner artifact byte quota exceeded.", 429, request, { "X-Quota": "MAX_OWNER_ARTIFACT_BYTES" });
  }

  const store = getStore(env);
  if (store.error) return errorResponse(store.error, 503, request);

  try {
    const artifactId = makeId("art");
    const ticket = await store.createUploadTicket({
      dataset_id: datasetId,
      filename: payload.filename,
      size_bytes: sizeBytes,
      sha256: payload.sha256,
      mime: payload.mime ?? "application/octet-stream",
      artifact_id: artifactId,
      owner: principal.owner
    });
    // Record a pending ledger entry counted against the per-owner quota until
    // the signed upload completes (status='stored') or expires.
    await insertRow(db, PROVIDER_SQL.insertUploadLedger, [
      makeId("led"), principal.owner, datasetId, artifactId, sizeBytes, "pending", nowIso()
    ]);
    return jsonResponse(providerPayload(request, env, {
      artifact_id: artifactId,
      ...ticket,
      owner: principal.owner,
      notice: "Private storage only. The signed URL expires; SHA-256 and byte count are enforced on upload."
    }), 201, request);
  } catch (fail) {
    return errorResponse(String(fail?.message ?? fail), 400, request);
  }
}
