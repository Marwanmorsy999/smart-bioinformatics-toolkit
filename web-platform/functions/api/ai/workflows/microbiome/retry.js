// POST /api/ai/workflows/microbiome/retry — single-use, bounded recovery of an
// upload-only failed run. M7.16C: verified owner + explicit `approved: true`.
import { handleRetry } from "./engine.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context, { fromBody: true, requireApproval: true });
  if (guard.response) return guard.response;
  return handleRetry(context.request, context.env, { fetchImpl: context.env?.FETCH_IMPL });
}
