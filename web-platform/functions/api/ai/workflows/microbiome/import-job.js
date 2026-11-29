// GET /api/ai/workflows/microbiome/import-job?run_id=<id> — read-only view of
// the stored qza import job. M7.16C: owned-run gate before any provider lookup.
import { handleImportJob } from "./engine.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context);
  if (guard.response) return guard.response;
  return handleImportJob(context.request, context.env, { fetchImpl: context.env?.FETCH_IMPL });
}
