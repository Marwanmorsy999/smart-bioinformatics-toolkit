// GET /api/ai/workflows/microbiome/submission-failures?run_id=... — stored
// diagnostics only, but scoped to the verified owner of the run.
import { handleSubmissionFailures } from "./engine.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context);
  if (guard.response) return guard.response;
  return handleSubmissionFailures(context.request, context.env);
}
