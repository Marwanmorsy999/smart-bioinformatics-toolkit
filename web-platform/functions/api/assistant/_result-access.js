// M7.18.1 shared internal result-access policy for the research assistant.
//
// This is the ONLY path by which the assistant may read a stored microbiome
// result. It reuses the M7.16B owner gate and the genuine result handler; it
// never reads a caller-supplied owner/project field and never forwards client
// headers into the internal result request. It is read-only and offline.

import { jsonResponse } from "../ai/_lib.js";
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
