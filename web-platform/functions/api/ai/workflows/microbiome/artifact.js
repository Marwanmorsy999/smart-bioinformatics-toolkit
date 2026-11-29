// GET /api/ai/workflows/microbiome/artifact?run_id=...&dataset_id=...
// Owner-scoped, streaming dataset-body proxy. M7.16C adds the HTTP-boundary
// gate so no provider body lookup happens for a denied caller.
import { handleArtifact } from "./engine.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context);
  if (guard.response) return guard.response;
  return handleArtifact(context.request, context.env, { fetchImpl: context.env?.FETCH_IMPL });
}
