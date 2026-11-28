// POST /api/providers/jobs/:id/cancel - cancel a job and release its reservation.
// M7.15: require an authenticated principal; provider_jobs.owner must match
// principal.owner. Cancellation keeps operator/owner; a consent id is NEVER
// accepted as proof of ownership. Cross-user cancellation is rejected.

import {
  jsonResponse, errorResponse, requireMethod, readJsonBody, getRegistry,
  providerPayload, normalizeForApi, safeString
} from "../../_lib.js";
import { getDb, getRow, runStatement, parseJson } from "../../../ai/_lib.js";
import { PROVIDER_SQL } from "../../_lib.js";
import { getGovernor } from "../../_lib.js";
import { JOB_STATUS } from "../../../../../providers/common/contract.js";
import { requirePrincipal, isAuthUnconfigured, authErrorResponse } from "../../../auth/_lib.js";

export async function onRequest(context) {
  const denied = requireMethod(context.request, "POST", "POST");
  if (denied) return denied;
  const { env, request, params } = context;
  const id = String(params?.id ?? "");
  const { payload, error } = await readJsonBody(request);
  if (error) return errorResponse(error, 400, request);

  const principal = await requirePrincipal(request, env);
  if (isAuthUnconfigured(principal)) return authErrorResponse(request, principal);
  if (!principal) return errorResponse("Authentication required.", 401, request);

  const db = getDb(env);
  if (!db) return errorResponse("D1 binding is unavailable.", 503, request);
  const row = await getRow(db, PROVIDER_SQL.getProviderJob, [id]);
  if (!row) return errorResponse("Provider job not found.", 404, request);
  if (String(row.owner ?? "") !== String(principal.owner)) {
    return errorResponse("Provider job not found.", 404, request);
  }

  const registry = getRegistry(env, { fetch: env?.FETCH_IMPL });
  const provider = registry.getProvider(row.provider);
  if (!provider) return errorResponse("Provider adapter is unavailable.", 503, request);

  try {
    const result = await provider.cancelJob(
      { job_id: row.provider_job_id, provider_job_id: row.provider_job_id },
      { fetch: env?.FETCH_IMPL }
    );
    await runStatement(db, PROVIDER_SQL.updateProviderJob, [
      JOB_STATUS.CANCELLED, new Date().toISOString(),
      JSON.stringify({ ...(parseJson(row.detail_json) ?? {}), cancellation: result }), id
    ]);
    try {
      const governor = getGovernor(env);
      await governor.initialize();
      await governor.recordUsage(row.provider, { jobs_cancelled: 1 });
    } catch { /* accounting is advisory after cancellation */ }
    return jsonResponse(providerPayload(request, env, {
      job: { id, provider: row.provider, status: JOB_STATUS.CANCELLED, cancelled: true, provider_result: result }
    }), 200, request);
  } catch (fail) {
    return normalizeForApi(row.provider, fail, request);
  }
}
