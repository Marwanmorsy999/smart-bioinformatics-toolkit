// GET /api/providers/galaxy/artifacts — owner-only, metadata-only registry.
// No file bytes, no public URLs and no provider credentials are returned.

import {
  jsonResponse, requireMethod, getDb, typedError, requireGalaxy, publicArtifact,
  galaxyArtifactOwnerAllowed
} from "./_lib.js";
import { requireOwner, providerPayload } from "../_lib.js";
import { operatorOwner } from "../../auth/_lib.js";
import { createGalaxyArtifactStore } from "../../../../storage/galaxy-artifacts.js";

export async function onRequest(context) {
  const denied = requireMethod(context.request, "GET", "GET");
  if (denied) return denied;
  const { request, env } = context;

  const ownerError = requireOwner(request, env);
  if (ownerError) return ownerError;
  const disabled = requireGalaxy(env, request);
  if (disabled) return disabled;
  const db = getDb(env);
  if (!db) return typedError("D1 binding is unavailable.", 503, request, "no_d1");

  let expectedOwner;
  try {
    expectedOwner = await operatorOwner(env.AI_AGENT_TOKEN);
  } catch {
    return typedError("Operator identity is unavailable.", 503, request, "auth_unconfigured");
  }
  const rawLimit = Number(new URL(request.url).searchParams.get("limit"));
  const limit = Math.max(1, Math.min(Number.isInteger(rawLimit) ? rawLimit : 50, 100));
  const listed = await createGalaxyArtifactStore(db, env, { fetch: env.FETCH_IMPL }).list(limit);
  // A list is bounded to <=100 rows, so per-row authoritative-owner checks are
  // bounded too. Cross-owned artifacts are filtered out, never enumerated.
  const rows = [];
  for (const row of listed) {
    if (await galaxyArtifactOwnerAllowed(env, row, expectedOwner)) rows.push(row);
  }
  return jsonResponse(providerPayload(request, env, {
    artifacts: rows.map(publicArtifact),
    count: rows.length,
    notice: "Metadata-only view of registered Galaxy dataset references; bytes stay in the Galaxy history."
  }), 200, request);
}
