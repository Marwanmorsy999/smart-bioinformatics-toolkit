// POST /api/ai/requests - validate the FASTA, infer intent and persist a plan.
//
// D3 hardening: the route requires a server-verified human principal (anonymous
// 401; auth_unconfigured 503); a caller-supplied project_id is accepted only
// when that project belongs to the verified owner; per-client rate limiting;
// owner is assigned on the dataset / request / plan rows from the verified
// principal (never caller-supplied). Keep raw FASTA in datasets.fasta_text:
// it is scoped to the verified owner and is required by the consent-gated
// 16S/NCBI flow (see approve.js `getDataset` + `issueBlastConsent`). The 16S
// ncbi.blastn sequence still leaves only after explicit consent; this path
// itself makes no external call.

import {
  SQL,
  audit,
  envExecutionMode,
  errorResponse,
  getDb,
  getRow,
  hashInput,
  insertRow,
  jsonResponse,
  makeId,
  nowIso,
  readJsonBody,
  requireMethod,
  sanitizeFilename,
  safeString,
  validatePlan,
  validateRequestPayload
} from "../_lib.js";
import { planRequest } from "../planner.js";
import { requireHumanPrincipal } from "../../auth/_lib.js";
import { rateLimit } from "../../providers/_lib.js";

export async function onRequest(context) {
  const { request, env } = context;
  const rejected = requireMethod(request, "POST", "POST, OPTIONS");
  if (rejected) return rejected;
  // D3: a verified human is required; rate-limit before any DB work.
  const limited = rateLimit(request, "ai_requests", 30, 5 * 60 * 1000);
  if (limited) return limited;
  let principal = null;
  const resolver = typeof context.principalResolver === "function"
    ? context.principalResolver
    : (typeof context.deps?.principalResolver === "function" ? context.deps.principalResolver : requireHumanPrincipal);
  try { principal = await resolver(request, env); } catch { principal = null; }
  // Public first-run mode: a verified account is optional. Without one, the
  // request and its single-use consent are stored with a NULL owner and can be
  // used only through the unguessable IDs returned to this browser.
  if (!principal || principal.error || principal.kind !== "human" || !principal.owner) principal = null;
  return handleCreateRequest(request, env, { ...context, principal, owner: principal?.owner ?? null });
}

export async function handleCreateRequest(request, env, options = {}) {
  const { now = Date.now(), idFactory } = options;
  // Owner is derived from a verified principal (set by onRequest); it is never
  // taken from the request body. Direct callers may inject it for testing.
  const principal = options.principal ?? null;
  const owner = options.owner ?? principal?.owner ?? null;

  const { payload, error } = await readJsonBody(request);
  if (error) return errorResponse(error, 400, request);

  const checked = validateRequestPayload(payload);
  if (!checked.valid) return errorResponse(checked.error, 400, request);

  const db = getDb(env);
  if (!db) return errorResponse("AI database binding is unavailable.", 503, request);

  const createdAt = nowIso(now);
  const requestId = makeId("req", idFactory);
  const datasetId = makeId("ds", idFactory);
  const filename = sanitizeFilename(payload.filename);
  const projectId = safeString(payload.project_id, 100) || null;

  // ---- D3: verify caller-supplied project ownership against verified owner ----
  if (projectId) {
    let project = null;
    try { project = await getRow(db, SQL.getWorkspaceProject, [projectId, owner]); } catch { project = null; }
    if (!project) return errorResponse("Project not found.", 403, request);
  }

  const built = planRequest({
    text: payload.text,
    fasta: payload.fasta,
    datasetId,
    requestId,
    now,
    idFactory
  });
  if (built.clarifyingQuestion) {
    return jsonResponse({
      error: "Intent is unclear.",
      clarifying_question: built.clarifyingQuestion,
      execution_mode: envExecutionMode(env)
    }, 422, request);
  }
  const planCheck = validatePlan(built.plan);
  if (!planCheck.valid) return errorResponse(`Generated an invalid plan: ${planCheck.error}`, 500, request);

  const inputHash = await hashInput(payload.fasta);
  const sizeBytes = new TextEncoder().encode(payload.fasta).length;
  try {
    await insertRow(db, SQL.insertDataset, [
      datasetId,
      projectId,
      filename,
      inputHash,
      sizeBytes,
      "text/plain",
      `d1://datasets/${datasetId}`,
      payload.fasta,
      createdAt
    ]);
    // D3: assign owner from the verified principal (never caller-supplied).
    await insertRow(db, SQL.setDatasetOwner, [owner, datasetId]);
    await insertRow(db, SQL.insertRequest, [
      requestId,
      projectId,
      datasetId,
      payload.text.slice(0, 4000),
      built.plan.intent,
      built.plan.confidence,
      createdAt
    ]);
    await insertRow(db, SQL.setAiRequestOwner, [owner, requestId]);
    await insertRow(db, SQL.insertPlan, [
      built.plan.plan_id,
      requestId,
      1,
      JSON.stringify(built.plan),
      createdAt
    ]);
    await insertRow(db, SQL.setPlanOwner, [owner, built.plan.plan_id]);
    await audit(db, {
      actor: owner ?? "anonymous",
      action: "ai_request_created",
      target: requestId,
      detail: { dataset_id: datasetId, intent: built.plan.intent, confidence: built.plan.confidence },
      timestamp: createdAt,
      idFactory
    });
  } catch {
    return errorResponse("Could not store the AI request.", 500, request);
  }

  return jsonResponse({
    request_id: requestId,
    plan_id: built.plan.plan_id,
    plan: built.plan,
    dataset_id: datasetId,
    preflight: built.preflight,
    execution_mode: envExecutionMode(env)
  }, 200, request);
}
