// M7.18.1 shared internal result-access policy for the research assistant.
//
// This is the ONLY path by which the assistant may read a stored microbiome
// result. It reuses the M7.16B owner gate and the genuine result handler; it
// never reads a caller-supplied owner/project field and never forwards client
// headers into the internal result request. It is read-only and offline.

import { jsonResponse, errorResponse, getDb, getRow, parseJson, SQL } from "../ai/_lib.js";
import {
  authorizeMicrobiomeAccess, isPublicDemoRun
} from "../ai/workflows/microbiome/ownership.js";
import { handleResult } from "../ai/workflows/microbiome/engine.js";
import { requireHumanPrincipal } from "../auth/_lib.js";

// M7.16B grammar: job_<16 hex> only. run_ ids and malformed ids fail closed.
export const STORED_RUN_ID_PATTERN = /^job_[0-9a-f]{16}$/;
export const SELF_RESULT_ORIGIN = "https://research-assistant.local";

export function isValidStoredRunId(runId) {
  return typeof runId === "string" && STORED_RUN_ID_PATTERN.test(runId);
}

function deny(request, status, body) {
  return { response: jsonResponse(body, status, request) };
}

/**
 * Authorize and load a stored microbiome result for interpretation.
 *
 * The principal resolver is bound to the ORIGINAL authenticated request, so
 * the server verifies the session cookie itself. The synthetic GET request
 * passed to handleResult carries only the validated run id and a fixed
 * internal origin; no client header is ever forwarded.
 *
 * @returns {Promise<
 *   {result: object, access: "public_demo"|"private_owner"} |
 *   {unavailable: true, access: "public_demo"|"private_owner", reason: string} |
 *   {response: Response}
 * >}
 */
export async function loadInterpretationResult(request, env, runId) {
  if (!isValidStoredRunId(runId)) {
    return deny(request, 400, {
      error: "run_id must be a valid job_<16 hex> id.", code: "invalid_run_id"
    });
  }

  const principalResolver = (req, currentEnv) => requireHumanPrincipal(request, env);

  // The gate is authoritative: its denial status and body are returned exactly
  // as produced, with no scientific field added or removed. A gate/DB failure
  // fails closed as 503 and is never turned into a successful interpretation.
  let access;
  try {
    access = await authorizeMicrobiomeAccess(request, env, runId, { principalResolver });
  } catch {
    return deny(request, 503, {
      error: "The result authorization check failed; nothing was reconstructed.",
      code: "result_authorization_unavailable"
    });
  }
  if (access.response) {
    // M7.20 M-1 existence-oracle correction, narrowly scoped: an anonymous
    // (or operator-token-only) probe of a PRIVATE run must receive the same
    // 401 sign_in_required as an existing private run. 404/409 and the literal
    // public-demo id are left exactly as the authoritative gate produced them;
    // authenticated callers keep their truthful 403 no_access.
    if (access.response.status === 403 && !isPublicDemoRun(runId)) {
      let principal;
      try {
        principal = await requireHumanPrincipal(request, env);
      } catch {
        return { response: access.response };
      }
      if (principal && principal.error === "auth_unconfigured") return { response: access.response };
      if (!principal || principal.kind !== "human" || !principal.owner) {
        return deny(request, 401, {
          error: "A verified human session is required; an operator token cannot access a private result.",
          code: "sign_in_required", access: "private"
        });
      }
    }
    return { response: access.response };
  }
  const accessLabel = access.demo === true ? "public_demo" : "private_owner";

  let response;
  try {
    const resultRequest = new Request(
      `${SELF_RESULT_ORIGIN}/api/ai/workflows/microbiome/result?run_id=${encodeURIComponent(runId)}`
    );
    response = await handleResult(resultRequest, env, { principalResolver });
    if (!response.ok) {
      // 409 is the honest "no stored result yet" case. Only AFTER authorization
      // may the caller render a 200 not_available payload with no science in it.
      if (response.status === 409) {
        let reason = "No stored result is available for this run.";
        try {
          const body = await response.json();
          if (typeof body?.error === "string") reason = body.error;
        } catch { /* keep the honest default */ }
        return { unavailable: true, access: accessLabel, reason };
      }
      return { response };
    }
    const result = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return deny(request, 503, {
        error: "The stored result was not an object; nothing was reconstructed.",
        code: "result_reader_unavailable"
      });
    }
    // Provenance is decided by the server-set field, never by the client.
    return {
      result,
      access: result.access === "public_demo" ? "public_demo" : "private_owner"
    };
  } catch {
    return deny(request, 503, {
      error: "The stored result reader failed; nothing was reconstructed.",
      code: "result_reader_unavailable"
    });
  }
}

export const WORKSPACE_PHYLO_RUN_ID_PATTERN = /^run_[0-9a-f]{16}$/;

/**
 * Read a phylogenetics result through the signed-in owner's workspace record.
 * Only persisted validation/provenance metadata is exposed here; sequence and
 * artifact bytes remain behind the dedicated workspace artifact endpoint.
 */
export async function loadPhyloWorkspaceResult(request, env, runId) {
  if (!WORKSPACE_PHYLO_RUN_ID_PATTERN.test(String(runId ?? ""))) {
    return { response: errorResponse("run_id must be a valid workspace run_<16 hex> id.", 400, request) };
  }
  let principal;
  try {
    principal = await requireHumanPrincipal(request, env);
  } catch {
    return { response: errorResponse("Researcher authentication is unavailable.", 503, request) };
  }
  if (principal?.error === "auth_unconfigured") {
    return { response: errorResponse("Researcher authentication is not configured.", 503, request) };
  }
  if (!principal || principal.kind !== "human" || !principal.owner) {
    return { response: errorResponse("A verified researcher session is required.", 401, request) };
  }
  const db = getDb(env);
  if (!db) return { response: errorResponse("Workspace database is unavailable.", 503, request) };
  try {
    const row = await getRow(db, SQL.getWorkspaceRun, [runId, principal.owner]);
    if (!row) return { response: errorResponse("Workspace run not found.", 404, request) };
    if (row.workflow_id !== "msa-phylogenetics") {
      return { response: errorResponse("This workspace run is not a phylogenetics result.", 409, request) };
    }
    const validation = parseJson(row.validation_json);
    if (row.state !== "succeeded" || !validation || !["pass", "pass_with_warnings"].includes(validation.status)) {
      return { response: errorResponse("A validated phylogenetics result is not available for this run.", 409, request) };
    }
    return {
      result: {
        run_id: row.public_id,
        status: row.state,
        workflow_id: row.workflow_id,
        workflow_version: row.workflow_version,
        objective: row.objective ?? null,
        validation,
        provenance: parseJson(row.provenance_json),
        artifact_refs: parseJson(row.artifact_refs_json) ?? [],
        created_at: row.created_at,
        completed_at: row.completed_at ?? null
      },
      access: "private_owner"
    };
  } catch {
    return { response: errorResponse("The stored phylogenetics result could not be read.", 503, request) };
  }
}
