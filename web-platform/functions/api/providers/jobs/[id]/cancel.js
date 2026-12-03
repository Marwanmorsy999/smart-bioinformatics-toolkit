// POST /api/providers/jobs/:id/cancel - cancel a job and release its reservation.
// M7.15: require an authenticated principal; provider_jobs.owner must match
// principal.owner. Cancellation keeps operator/owner; a consent id is NEVER
// accepted as proof of ownership. Cross-user cancellation is rejected.

import {
  jsonResponse, errorResponse, requireMethod, readJsonBody, authorizeProviderJob,
  providerPayload, normalizeForApi, getGovernor, PROVIDER_SQL
} from "../../_lib.js";
import { runStatement, parseJson } from "../../../ai/_lib.js";
import { JOB_STATUS } from "../../../../../providers/common/contract.js";

export async function onRequest(context) {
  const denied = requireMethod(context.request, "POST", "POST");
  if (denied) return denied;
  const { env, request, params } = context;
  const id = String(params?.id ?? "");

  const auth = await authorizeProviderJob(request, env, id);
  if (auth.response) return auth.response;
  const { row, db, registry } = auth;

  const { error } = await readJsonBody(request);
  if (error) return errorResponse(error, 400, request);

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
    return normalizeForApi(row.provider, fail, request, env);
  }
}
