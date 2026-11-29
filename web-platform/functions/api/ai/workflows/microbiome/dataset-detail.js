// GET /api/ai/workflows/microbiome/dataset-detail?run_id=...&dataset_id=...
// M7.16C: owned-run gate before the provider is asked for dataset metadata.
import { handleDatasetDetail } from "./engine.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context);
  if (guard.response) return guard.response;
  return handleDatasetDetail(context.request, context.env, { fetchImpl: context.env?.FETCH_IMPL });
}
