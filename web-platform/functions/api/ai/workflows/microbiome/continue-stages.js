// POST /api/ai/workflows/microbiome/continue-stages — bounded continuation.
// M7.16C: verified owner + explicit per-request `approved: true`.
import { handleContinueStages } from "./engine.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context, { fromBody: true, requireApproval: true });
  if (guard.response) return guard.response;
  return handleContinueStages(context.request, context.env, { fetchImpl: context.env?.FETCH_IMPL });
}
