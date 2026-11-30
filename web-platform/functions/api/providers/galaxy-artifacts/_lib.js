// Shared helpers for the Galaxy artifact endpoints.
// Consent is verified before any provider transmission; errors are typed via a
// whitelisted code header and never carry provider bodies or credentials.

import {
  SQL, errorResponse, jsonResponse, requireMethod, getDb, getRow, runStatement,
  nowIso, safeString
} from "../../ai/_lib.js";
import { PROVIDER_SQL, isEnabled, requireOwner } from "../_lib.js";
import { operatorOwner } from "../../auth/_lib.js";
import {
  GALAXY_ARTIFACT_SQL, artifactError, isArtifactError, MAX_UPLOAD_BYTES,
  isAllowedFilename, isSha256, publicArtifact, sanitizeFilename
} from "../../../../storage/galaxy-artifacts.js";

export {
  errorResponse, jsonResponse, requireMethod, getDb, safeString,
  artifactError, isArtifactError, MAX_UPLOAD_BYTES, isAllowedFilename,
  isSha256, publicArtifact, sanitizeFilename
};

export function typedError(message, status, request, code, detail = {}) {
  return errorResponse(message, status, request, {
    "X-Error-Detail": JSON.stringify({ code, ...detail })
  });
}

export function artifactFailure(error, request) {
  if (isArtifactError(error)) {
    return typedError(error.message, error.status, request, error.code, error.detail ?? {});
  }
  return typedError("Galaxy artifact request failed.", 500, request, "internal_error");
}

export function requireGalaxy(env, request) {
  if (!isEnabled(env, "galaxy")) {
    return typedError("Galaxy provider is disabled.", 403, request, "provider_disabled", { provider: "galaxy" });
  }
  return null;
}

export function headerString(request, name, max = 200) {
  return safeString(request?.headers?.get?.(name) ?? "", max);
}

// M7.21.2: an artifact id is not a credential. Resolve the ONE authoritative
// owner from the artifact's dataset (and, when present, its project). Zero,
// ambiguous or conflicting owners fail closed. This never reads artifact bytes
// or contacts Galaxy; it is only a metadata lookup on the authoritative rows.
async function authoritativeArtifactOwner(db, row) {
  if (!db || !row?.dataset_id) return null;
  let dataset;
  try {
    // Metadata-only: only owner/project_id are needed to resolve authority.
    dataset = await getRow(db, SQL.getDatasetOwnership, [row.dataset_id]);
  } catch {
    return null;
  }
  if (!dataset) return null;
  let owner = typeof dataset.owner === "string" ? dataset.owner : null;
  if (dataset.project_id) {
    let project;
    try {
      project = await getRow(db, SQL.getProjectOwnerById, [dataset.project_id]);
    } catch {
      return null;
    }
    if (!project?.owner) return null;
    if (owner && owner !== project.owner) return null;
    owner = project.owner;
  }
  return owner || null;
}

/** True only when the artifact's dataset owner equals this operator identity. */
export async function galaxyArtifactOwnerAllowed(env, row, expectedOwner) {
  const owner = await authoritativeArtifactOwner(getDb(env), row);
  return !!expectedOwner && !!owner && owner === expectedOwner;
}

/**
 * Owner-scoped, metadata-only list query. The authoritative-owner predicates
 * are evaluated by D1 BEFORE ORDER/LIMIT, so no caller-owned row can be hidden
 * by a cross-owned artifact on an earlier page. Selects artifact metadata only;
 * no dataset bytes, project settings or provider credentials are returned.
 */
export async function listOwnedGalaxyArtifacts(db, expectedOwner, limit) {
  if (!db || !expectedOwner) return [];
  const result = await db.prepare(GALAXY_ARTIFACT_SQL.listArtifactsForOwner)
    .bind(expectedOwner, expectedOwner, limit).all();
  return result?.results ?? [];
}

/**
 * Gate the metadata/download routes. The operator token is required (these
 * routes remain operator-only) and the derived operator owner must match the
 * authoritative dataset owner. Denials are neutral 404s: no artifact metadata,
 * no download URL and no provider call reaches the caller.
 */
export async function authorizeGalaxyArtifact(request, env, row) {
  const ownerError = requireOwner(request, env);
  if (ownerError) return { response: ownerError };
  let expectedOwner;
  try {
    expectedOwner = await operatorOwner(env.AI_AGENT_TOKEN);
  } catch {
    return { response: typedError("Operator identity is unavailable.", 503, request, "auth_unconfigured") };
  }
  if (!getDb(env)) return { response: typedError("D1 binding is unavailable.", 503, request, "no_d1") };
  const allowed = await galaxyArtifactOwnerAllowed(env, row, expectedOwner);
  if (!allowed) {
    return { response: typedError("Galaxy artifact not found.", 404, request, "artifact_not_found") };
  }
  return { allowed: true, owner: expectedOwner };
}

export const DS_ID_PATTERN = /^ds_[0-9a-f]{16}$/;
export const CONSENT_ID_PATTERN = /^pcon_[0-9a-f]{16}$/;

// Verify the exact consent record the upload claims: granted, unexpired,
// unused, scoped to galaxy and to this very dataset. Throws a typed artifact
// error so the caller can answer before opening any connection to Galaxy.
export async function verifyConsent(db, { consentId, datasetId, owner, datasetSha256, now = Date.now() }) {
  if (!CONSENT_ID_PATTERN.test(consentId)) {
    throw artifactError("invalid_consent_id", "X-Consent-Id must be a pcon_ identifier.", 400);
  }
  if (!DS_ID_PATTERN.test(datasetId)) {
    throw artifactError("invalid_dataset_id", "X-Dataset-Id must be a ds_ identifier.", 400);
  }
  const row = await getRow(db, PROVIDER_SQL.getConsentRecord, [consentId]);
  if (!row) throw artifactError("consent_not_found", "Consent record not found.", 403);
  // M7.15: consent is owner-bound. A consent issued to another principal
  // cannot authorize this transfer even if the id and dataset id are known.
  if (!owner || String(row.owner ?? "") !== String(owner)) {
    throw artifactError("consent_owner_mismatch", "Consent is not owned by the authenticated principal.", 403);
  }
  if (!datasetSha256 || !row.dataset_sha256 || String(row.dataset_sha256).toLowerCase() !== String(datasetSha256).toLowerCase()) {
    throw artifactError("consent_dataset_hash_mismatch", "Consent dataset hash does not match the registered dataset.", 403);
  }
  if (row.provider !== "galaxy") {
    throw artifactError("consent_provider_mismatch", "Consent was not granted for Galaxy.", 403);
  }
  if (row.dataset_id !== datasetId) {
    throw artifactError("consent_dataset_mismatch", "Consent does not cover this dataset.", 403);
  }
  if (Number(row.granted) !== 1) {
    throw artifactError("consent_denied", "Consent was denied or revoked.", 403);
  }
  if (row.used_at) {
    throw artifactError("consent_spent", "Consent has already been used.", 403);
  }
  if (!row.expires_at || !(Date.parse(row.expires_at) > now)) {
    throw artifactError("consent_expired", "Consent has expired.", 403);
  }
  return row;
}

// Single use: a spent consent cannot authorize a second external transfer.
export async function consumeConsent(db, consentId) {
  const result = await runStatement(db, PROVIDER_SQL.consumeConsent, [nowIso(), consentId]);
  return Number(result?.meta?.changes ?? result?.changes ?? 0) > 0;
}
