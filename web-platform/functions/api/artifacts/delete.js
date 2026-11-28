// POST /api/artifacts/delete?... - user-facing deletion.
// M7.15: require an authenticated principal; artifact owner matches principal,
// OR a valid consent bound to the principal + artifact dataset. No anonymous.
// Cross-user artifact deletion is rejected. A signed delete ticket, if
// presented, is an additional integrity check, never a substitute for owner/
// consent authorization.

import {
  jsonResponse, errorResponse, requireMethod, providerPayload,
  getStore, PROVIDER_SQL, getDb, getRow, runStatement, nowIso
} from "./_lib.js";
import { requirePrincipal, isAuthUnconfigured, authErrorResponse } from "../auth/_lib.js";

export async function onRequest(context) {
  const denied = requireMethod(context.request, "POST", "POST");
  if (denied) return denied;
  const { env, request } = context;

  const principal = await requirePrincipal(request, env);
  if (isAuthUnconfigured(principal)) return authErrorResponse(request, principal);
  if (!principal) return errorResponse("Authentication required.", 401, request);

  const store = getStore(env);
  if (store.error) return errorResponse(store.error, 503, request);
  const url = new URL(request.url);
  const ticket = await store.verify(url.searchParams.get("ticket"), "delete");

  const db = getDb(env);
  if (!db) return errorResponse("D1 binding is unavailable.", 503, request);
  const artifactId = ticket?.artifact_id ?? url.searchParams.get("id") ?? "";
  const row = await getRow(db, PROVIDER_SQL.getArtifactRecord, [artifactId]);
  if (!row) return errorResponse("Artifact not found.", 404, request);

  const isOwner = String(row.owner ?? "") === String(principal.owner);
  if (!isOwner) {
    // OR a valid consent bound to the principal + artifact dataset.
    const consentId = url.searchParams.get("consent_id") ?? "";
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

  // A presented signed delete ticket must match this artifact.
  if (ticket && ticket.object_key !== row.object_key) {
    return errorResponse("Delete ticket does not match artifact.", 403, request);
  }

  try {
    await store.deleteObject(row.object_key);
    await runStatement(db, PROVIDER_SQL.markArtifactDeleted, ["deleted", nowIso(), artifactId]);
    return jsonResponse(providerPayload(request, env, {
      artifact_id: artifactId, deleted: true, deleted_at: nowIso(),
      notice: "Private object removed; transfer ledger deletion status updated."
    }), 200, request);
  } catch (fail) {
    return errorResponse(String(fail?.message ?? fail), 503, request);
  }
}
