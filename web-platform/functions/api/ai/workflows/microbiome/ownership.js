// M7.16B owner gate for stored microbiome results and their artifacts.
//
// Fail closed: every private result requires a server-verified HUMAN session
// whose owner matches the ownership row recorded at run creation. The operator
// token is deliberately not a substitute, and no owner/project field supplied
// by the caller is ever trusted on a read. The only public exception is the
// explicitly allowlisted demo run, stored as is_demo = 1 by migration 0014.

import { SQL, getDb, getRow, jsonResponse } from "../../_lib.js";
import { authErrorResponse, requireHumanPrincipal } from "../../../auth/_lib.js";

export const PUBLIC_DEMO_RUN_ID = "job_a8817e35d7534d98";

const RUN_ID_PATTERN = /^job_[0-9a-f]{16}$/;

// Exact match only: no prefix, wildcard or case-insensitive fallback.
export function isPublicDemoRun(runId) {
  return runId === PUBLIC_DEMO_RUN_ID;
}

function deny(request, status, body) {
  return { response: jsonResponse(body, status, request) };
}

/**
 * @returns {Promise<{allowed: true, demo: boolean, owner: string|null} | {response: Response}>}
 */
export async function authorizeMicrobiomeAccess(request, env, runId, options = {}) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    return deny(request, 400, { error: "Invalid microbiome run id.", code: "invalid_run_id" });
  }
  const db = getDb(env);
  if (!db) {
    return deny(request, 503, { error: "AI database binding is unavailable.", code: "db_unavailable" });
  }

  // The single public demo is granted ONLY by its stored, explicitly approved
  // ownership row. The literal run id alone grants nothing.
  if (isPublicDemoRun(runId)) {
    const demoRow = await getRow(db, SQL.getMicrobiomeOwnership, [runId]);
    if (!demoRow || demoRow.is_demo !== 1) {
      return deny(request, 403, { error: "You do not have access to this result.", code: "no_access" });
    }
    return { allowed: true, demo: true, owner: demoRow.owner ?? null };
  }

  // Public account-free runs use a reserved owner value and never attach to
  // workspace projects. The random run id is returned only to the creator's
  // browser; identical inputs are deduped only within this public scope.
  const ownership = await getRow(db, SQL.getMicrobiomeOwnership, [runId]);
  if (!ownership || ownership.is_demo === 1) {
    return deny(request, 403, { error: "You do not have access to this result.", code: "no_access" });
  }
  if (ownership.owner === "public" && !ownership.project_id) {
    return { allowed: true, demo: false, public: true, owner: null };
  }
  if (!ownership.owner) {
    return deny(request, 403, { error: "You do not have access to this result.", code: "no_access" });
  }

  const principalResolver = typeof options.principalResolver === "function"
    ? options.principalResolver : requireHumanPrincipal;
  const principal = await principalResolver(request, env);
  const unconfigured = authErrorResponse(request, principal);
  if (unconfigured) return { response: unconfigured };
  if (!principal || principal.kind !== "human" || !principal.owner) {
    return deny(request, 401, {
      error: "A verified human session is required; an operator token cannot access a private result.",
      code: "sign_in_required", access: "private"
    });
  }

  if (ownership.owner !== principal.owner) {
    return deny(request, 403, { error: "You do not have access to this result.", code: "no_access" });
  }
  return { allowed: true, demo: false, owner: principal.owner };
}
