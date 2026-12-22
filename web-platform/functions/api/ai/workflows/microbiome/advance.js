// POST /api/ai/workflows/microbiome/advance — ONE bounded operation per call.
// M7.16C: requires a verified owner AND an explicit per-request `approved: true`
// body flag. A stored plan step or chat message never substitutes for it.
import { advanceWithLease } from "./follow.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context, { fromBody: true, requireApproval: true });
  if (guard.response) return guard.response;
  return advanceWithLease(context.request, context.env, guard.runId, { fetchImpl: context.env?.FETCH_IMPL });
}
