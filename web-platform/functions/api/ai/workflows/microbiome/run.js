// POST /api/ai/workflows/microbiome/run - create the single, refresh-safe run.
import { handleRun } from "./engine.js";
export async function onRequest(context) {
  // Pass through test/runtime injection seams; the HTTP gate itself lives in
  // handleRun. Public API shape is unchanged. No new authority is added here.
  const deps = context?.deps ?? {};
  return handleRun(context.request, context.env, {
    fetchImpl: context.fetchImpl ?? context.env?.FETCH_IMPL,
    ...(typeof deps.principalResolver === "function" ? { principalResolver: deps.principalResolver } : {}),
    ...(typeof context?.principalResolver === "function" ? { principalResolver: context.principalResolver } : {}),
    ...(typeof deps.governorFactory === "function" ? { governorFactory: deps.governorFactory } : {}),
    ...(deps.governor ? { governor: deps.governor } : {}),
    ...(context?.now !== undefined ? { now: context.now } : {}),
    ...(context?.idFactory !== undefined ? { idFactory: context.idFactory } : {})
  });
}
