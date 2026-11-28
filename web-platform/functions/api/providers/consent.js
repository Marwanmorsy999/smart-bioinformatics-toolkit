// POST /api/providers/consent - explicit, per-provider destination consent.
// Consent records are short-lived, single-use, scoped to one dataset + one
// provider + one operation + one destination, and owned by the authenticated
// principal. Required before any external transmission (including Galaxy).

import {
  jsonResponse, errorResponse, requireMethod, readJsonBody,
  providerPayload, safeString, nowIso, isPublicId, rateLimit
} from "./_lib.js";
import { getDb, insertRow, makeId } from "../ai/_lib.js";
import { PROVIDER_SQL, verifyOwnedDataset } from "./_lib.js";
import { PROVIDER_IDS, OPERATIONS } from "../../../providers/common/contract.js";
import { requireHumanPrincipal, isAuthUnconfigured, authErrorResponse } from "../auth/_lib.js";

const MAX_CONSENT_TTL_MS = 30 * 60 * 1000;

export async function onRequest(context) {
  const denied = requireMethod(context.request, "POST", "POST");
  if (denied) return denied;
  const { env, request } = context;

  // M7.15: require an authenticated principal. Consent owner is NEVER taken
  // from the payload; it is bound to principal.owner.
  const principal = await requireHumanPrincipal(request, env);
  if (isAuthUnconfigured(principal)) return authErrorResponse(request, principal);
  if (!principal) return errorResponse("Authentication required.", 401, request);

  const limited = rateLimit(request, "consent", 20, 5 * 60 * 1000);
  if (limited) return limited;
  const { payload, error } = await readJsonBody(request);
  if (error) return errorResponse(error, 400, request);

  const provider = safeString(payload.provider, 50);
  const datasetId = safeString(payload.dataset_id, 100);
  if (!PROVIDER_IDS.includes(provider)) return errorResponse("Unknown provider.", 400, request);
  if (!isPublicId(datasetId)) return errorResponse("Invalid dataset_id.", 400, request);
  if (payload.granted !== true) {
    return errorResponse("Explicit granted=true is required; denial is the default.", 403, request, { "X-Governor-Reason": "consent_denied" });
  }
  const scope = payload.scope && typeof payload.scope === "object" && !Array.isArray(payload.scope)
    ? JSON.stringify(payload.scope) : JSON.stringify({});
  const scopeObj = JSON.parse(scope);

  const db = getDb(env);
  if (!db) return errorResponse("D1 binding is unavailable.", 503, request);

  // Verify the dataset exists and is owned by the principal (and its project).
  const owned = await verifyOwnedDataset(db, datasetId, principal.owner);
  if (owned.error) return errorResponse(owned.error, owned.error.includes("not owned") ? 403 : 404, request);
  const dataset = owned.dataset;

  // Destination is server-side and bound to the provider; never from payload.
  // Requirement: destination matches provider. No invented external config.
  const destination = provider;
  // Operation bound by this consent. Defaults to submit_job; must match the
  // job operation later. scope.operation, if present, must agree.
  const operation = safeString(payload.operation, 50)
    || safeString(scopeObj.operation, 50)
    || OPERATIONS.SUBMIT_JOB;
  if (scopeObj.operation && scopeObj.operation !== operation) {
    return errorResponse("scope.operation conflicts with operation.", 400, request);
  }

  const datasetSha256 = String(dataset.sha256 ?? "").toLowerCase();

  // transfer_scope = scope_json + provider + destination + operation + the
  // permitted scope. Stored alongside scope_json; never trusted from payload
  // for owner/dataset hash.
  const transferScope = JSON.stringify({
    scope_json: scopeObj,
    provider,
    destination,
    operation,
    permitted_scope: scopeObj
  });

  const ttlMs = Number.isFinite(payload.ttl_seconds)
    ? Math.min(MAX_CONSENT_TTL_MS, Math.max(60_000, payload.ttl_seconds * 1000))
    : MAX_CONSENT_TTL_MS;
  const publicId = makeId("pcon");
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  await insertRow(db, PROVIDER_SQL.insertConsentRecord, [
    publicId, datasetId, provider, destination,
    scope, 1, createdAt, expiresAt,
    principal.owner, datasetSha256, operation, transferScope
  ]);

  return jsonResponse(providerPayload(request, env, {
    consent: {
      id: publicId, dataset_id: datasetId, provider, granted: true,
      created_at: createdAt, expires_at: expiresAt,
      revocable: true, single_use: true,
      owner: principal.owner,
      dataset_sha256: datasetSha256,
      operation,
      destination,
      scope: scopeObj,
      transfer_scope: JSON.parse(transferScope)
    },
    notice: `Consent covers only ${provider} and dataset ${datasetId} for operation ${operation}. It is single-use and short-lived; a switch to another destination/provider/operation requires new consent.`
  }), 201, request);
}
