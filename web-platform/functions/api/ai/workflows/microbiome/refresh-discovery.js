// POST /api/ai/workflows/microbiome/refresh-discovery — GET-only provider
// discovery refresh of an owned run. M7.16C: verified owner + explicit approval.
import { handleRefreshDiscovery } from "./engine.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context, { fromBody: true, requireApproval: true });
  if (guard.response) return guard.response;
  return handleRefreshDiscovery(context.request, context.env, { fetchImpl: context.env?.FETCH_IMPL });
}
