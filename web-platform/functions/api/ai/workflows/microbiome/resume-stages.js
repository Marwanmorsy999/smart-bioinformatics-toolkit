// POST /api/ai/workflows/microbiome/resume-stages — bounded stage recovery.
// M7.16C: verified owner + explicit per-request `approved: true`.
import { handleResumeStages } from "./engine.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context, { fromBody: true, requireApproval: true });
  if (guard.response) return guard.response;
  return handleResumeStages(context.request, context.env, { fetchImpl: context.env?.FETCH_IMPL });
}
