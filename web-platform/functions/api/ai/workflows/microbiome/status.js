// GET /api/ai/workflows/microbiome/status?run_id=... — read-only stage status.
// M7.16C: the HTTP boundary authorizes before the engine is invoked, including
// when the test-only legacyStatusAdvance flag is enabled. A status read can
// never drive execution for an anonymous or cross-user caller.
import { handleStatus } from "./engine.js";
import { guardRunRequest } from "../../run_ownership.js";

export async function onRequest(context) {
  const guard = await guardRunRequest(context);
  if (guard.response) return guard.response;
  return handleStatus(context.request, context.env, { fetchImpl: context.env?.FETCH_IMPL });
}
