// GET /api/artifacts/:id/download-url - short-lived signed download ticket.
// M7.15: require an authenticated principal; artifact owner matches principal,
// OR a valid consent bound to the principal + artifact dataset. No anonymous.
// Cross-user artifact access is rejected.

import {
  jsonResponse, errorResponse, requireMethod, providerPayload,
  getStore, PROVIDER_SQL, getDb, getRow, safeString
} from "../_lib.js";
import { requirePrincipal, isAuthUnconfigured, authErrorResponse } from "../../auth/_lib.js";

export async function onRequest(context) {
  const denied = requireMethod(context.request, "GET", "GET");
  if (denied) return denied;
  const { env, request, params } = context;
  const id = String(params?.id ?? "");

  const principal = await requirePrincipal(request, env);
  if (isAuthUnconfigured(principal)) return authErrorResponse(request, principal);
  if (!principal) return errorResponse("Authentication required.", 401, request);

  const db = getDb(env);
  if (!db) return errorResponse("D1 binding is unavailable.", 503, request);
  const row = await getRow(db, PROVIDER_SQL.getArtifactRecord, [id]);
  if (!row || row.status !== "stored" || row.deleted_at) {
    return errorResponse("Artifact is unavailable.", 404, request);
  }

  const isOwner = String(row.owner ?? "") === String(principal.owner);
  if (!isOwner) {
    // OR a valid consent bound to the principal + artifact dataset.
    const consentId = safeString(new URL(request.url).searchParams.get("consent_id"), 100);
    if (!/^pcon_[0-9a-f]{16}$/.test(consentId)) {
      return errorResponse("Artifact owner or a valid consent_id is required.", 403, request);
    }
    const consent = await getRow(db, PROVIDER_SQL.getConsentRecord, [consentId]);
    const validConsent = consent
      && Number(consent.granted) === 1
      && !consent.used_at
      && String(consent.owner ?? "") === String(principal.owner)
      && consent.dataset_id === row.dataset_id
      && consent.expires_at && Date.parse(consent.expires_at) > Date.now();
    if (!validConsent) {
      return errorResponse("Consent is invalid, not owner-bound, or expired for this dataset.", 403, request);
    }
  }

  const store = getStore(env);
  if (store.error) return errorResponse(store.error, 503, request);
  try {
    const ticket = await store.createDownloadTicket({
      dataset_id: row.dataset_id, object_key: row.object_key,
      filename: row.filename, mime: row.mime, bytes: row.bytes,
      ttl_seconds: 300
    });
    return jsonResponse(providerPayload(request, env, {
      artifact_id: id, ...ticket,
      sha256: row.sha256, bytes: row.bytes, filename: row.filename
    }), 200, request);
  } catch (fail) {
    return errorResponse(String(fail?.message ?? fail), 503, request);
  }
}
