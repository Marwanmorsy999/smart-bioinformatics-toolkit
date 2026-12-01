// GET /api/ai/workflows/microbiome/result?run_id=... — stored result only.
// M7.16C: HTTP-boundary gate mirrors the engine's owner gate (and the public
// demo allowlist) so no result_json is reached for a denied caller.
import { handleResult } from "./engine.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context);
  if (guard.response) return guard.response;
  return handleResult(context.request, context.env);
}
