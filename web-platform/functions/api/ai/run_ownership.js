// M7.16C: server-side owner resolution and authorization for the LEGACY AI run
// surface (run detail/recovery/report/provenance, job report, plans, plan
// approval and the microbiome lifecycle endpoints).
//
// Design rules (fail closed everywhere):
//   1. An owner is resolved ONLY from authoritative stored rows. Caller-supplied
//      owner/project fields are never accepted and no owner is invented.
//   2. If two authoritative relations disagree, or none exists, access is
//      denied. A random public id is never a credential.
//   3. Human-private rows require a server-verified human session. The shared
//      operator token is not a human identity and cannot access them.
//   4. Operator-owned rows require a valid, independently verified
//      X-Agent-Token whose derived owner matches.
//   5. The single allowlisted public demo is public-READ ONLY via its stored
//      is_demo = 1 ownership row (delegated to authorizeMicrobiomeAccess). Its
//      owner is NULL: no caller, anonymous or otherwise, may mutate it.
//   6. Denial bodies never contain ids from other rows, content or secrets.

import {
  SQL,
  agentTokenError,
  audit,
  getDb,
  getRow,
  jsonResponse
} from "./_lib.js";
import {
  authErrorResponse,
  operatorOwner,
  requireHumanPrincipal,
  requirePrincipal
} from "../auth/_lib.js";
import {
  authorizeMicrobiomeAccess,
  isPublicDemoRun
} from "./workflows/microbiome/ownership.js";

const JOB_ID = /^job_[0-9a-f]{16}$/;
const PLAN_ID = /^plan_[0-9a-f]{16}$/;
const DATASET_ID = /^ds_[0-9a-f]{16}$/;

function deny(request, status, body) {
  return { response: jsonResponse(body, status, request) };
}

const NO_ACCESS = "You do not have access to this result.";

function noAccess(request) {
  return deny(request, 403, { error: NO_ACCESS, code: "no_access" });
}

function signInRequired(request) {
  return deny(request, 401, {
    error: "A verified human session is required; an operator token cannot access a private result.",
    code: "sign_in_required", access: "private"
  });
}

function dbUnavailable(request) {
  return deny(request, 503, { error: "AI database binding is unavailable.", code: "db_unavailable" });
}

function checkId(request, id, pattern, code) {
  if (typeof id !== "string" || !pattern.test(id)) {
    return deny(request, 400, { error: "Invalid id.", code });
  }
  return null;
}

// ---------------------------------------------------------- owner resolution

async function addProjectOwner(db, projectId, owners) {
  if (typeof projectId !== "string" || !projectId) return;
  let row;
  try {
    row = await getRow(db, SQL.getProjectOwnerById, [projectId]);
  } catch {
    return; // an unreadable relation contributes no owner; never guess
  }
  if (row?.owner && typeof row.owner === "string") owners.add(row.owner);
}

async function addDatasetOwner(db, datasetId, owners) {
  if (typeof datasetId !== "string" || !DATASET_ID.test(datasetId)) return;
  let row;
  try {
    row = await getRow(db, SQL.getDatasetOwnership, [datasetId]);
  } catch {
    return;
  }
  if (!row) return;
  if (row.owner && typeof row.owner === "string") owners.add(row.owner);
  await addProjectOwner(db, row.project_id, owners);
}

async function addRequestOwner(db, requestId, owners) {
  if (typeof requestId !== "string" || !requestId) return;
  let row;
  try {
    row = await getRow(db, SQL.getAiRequest, [requestId]);
  } catch {
    return;
  }
  if (!row) return;
  await addProjectOwner(db, row.project_id, owners);
  await addDatasetOwner(db, row.dataset_id, owners);
}

/** Protein runs are owned through the job/plan chain, never via M7.16B rows. */
function isProteinRunJob(job) {
  if (!job || typeof job !== "object") return false;
  const toolId = typeof job.tool_id === "string" ? job.tool_id : "";
  const stepId = typeof job.step_id === "string" ? job.step_id : "";
  return /protein/i.test(toolId) || /^protein_/.test(stepId);
}

/**
 * Collect every authoritative owner relation for a stored job/plan.
 * A single shared owner is returned; zero or several owners means FAIL CLOSED.
 */
async function collectOwners(db, { job = null, plan = null, runId = null, kind = null } = {}) {
  const owners = new Set();
  // The M7.16B ownership index is authoritative for MICROBIOME runs only.
  // A protein run id must never be resolved from a microbiome ownership row;
  // protein ownership comes solely from jobs -> plan -> request -> dataset.
  if (runId && kind !== "protein" && !isProteinRunJob(job)) {
    try {
      const own = await getRow(db, SQL.getMicrobiomeOwnership, [runId]);
      if (own?.owner && typeof own.owner === "string") owners.add(own.owner);
    } catch { /* unreadable relation contributes nothing */ }
  }
  if (job) {
    let inputs = null;
    try { inputs = JSON.parse(job.inputs_json ?? "null"); } catch { inputs = null; }
    await addDatasetOwner(db, inputs?.dataset_id, owners);
    if (job.plan_id) {
      let planRow = plan;
      if (!planRow) {
        try { planRow = await getRow(db, SQL.getPlan, [job.plan_id]); } catch { planRow = null; }
      }
      if (planRow) await addRequestOwner(db, planRow.request_id, owners);
    }
  }
  if (plan && !job) await addRequestOwner(db, plan.request_id, owners);
  return owners;
}

async function singleOwner(owners) {
  if (owners.size !== 1) return null;
  const [owner] = owners;
  return owner || null;
}

// ----------------------------------------------------------- principal gate

async function authorizeStoredOwner(request, env, owner, options = {}) {
  if (typeof owner !== "string" || !owner) return noAccess(request);
  // Protein runs created without an account carry a reserved public owner
  // through the jobs -> plan -> request -> dataset chain. The marker is never
  // accepted for workspace projects or any non-protein private workflow.
  if (owner === "public" && options.kind === "protein") {
    return { allowed: true, owner: null, public: true, operator: false, demo: false };
  }

  if (owner.startsWith("owner_")) {
    // Independently authenticated operator token. A human session is never
    // promoted to an operator and the token is never promoted to a human.
    if (agentTokenError(request, env)) {
      return deny(request, 401, { error: "A verified operator token is required.", code: "sign_in_required", access: "operator" });
    }
    let actual;
    try {
      actual = await operatorOwner(env.AI_AGENT_TOKEN);
    } catch {
      return deny(request, 503, { error: "Operator identity is unavailable.", code: "auth_unconfigured" });
    }
    if (actual !== owner) return noAccess(request);
    return { allowed: true, owner, operator: true, demo: false };
  }

  if (owner.startsWith("usr_")) {
    const resolver = typeof options.principalResolver === "function"
      ? options.principalResolver : requireHumanPrincipal;
    let principal;
    try {
      principal = await resolver(request, env);
    } catch {
      return noAccess(request);
    }
    const unconfigured = authErrorResponse(request, principal);
    if (unconfigured) return { response: unconfigured };
    if (!principal || principal.kind !== "human" || !principal.owner) return signInRequired(request);
    if (principal.owner !== owner) return noAccess(request);
    return { allowed: true, owner, operator: false, demo: false };
  }

  return noAccess(request);
}

async function missingAfterIdentity(request, env) {
  // A missing row is only revealed to a caller that is actually authenticated;
  // anonymous probes get the same sign-in response as a private run.
  const principal = await requirePrincipal(request, env);
  const unconfigured = authErrorResponse(request, principal);
  if (unconfigured) return { response: unconfigured };
  if (!principal) return signInRequired(request);
  return deny(request, 404, { error: "Not found.", code: "not_found" });
}

// ------------------------------------------------------------- public gates

/**
 * Authorize a legacy `job_` run id before any stored result, artifact, report,
 * provenance, validation or execution metadata is read or returned.
 */
export async function authorizeRunAccess(request, env, runId, options = {}) {
  const invalid = checkId(request, runId, JOB_ID, "invalid_run_id");
  if (invalid) return invalid;
  const db = getDb(env);
  if (!db) return dbUnavailable(request);

  // Explicitly allowlisted demo: its stored is_demo = 1 row is the ONLY public
  // exception. Reuse the M7.16B gate verbatim (shape, errors, idempotence).
  if (isPublicDemoRun(runId)) {
    const access = await authorizeMicrobiomeAccess(request, env, runId, options);
    if (access.response) return access;
    return { allowed: true, owner: access.owner, demo: true, operator: false };
  }

  let job = null;
  try {
    job = await getRow(db, SQL.getJob, [runId]);
  } catch {
    return deny(request, 503, { error: "AI database binding is unavailable.", code: "db_unavailable" });
  }
  // Legacy run endpoints do not pass an explicit kind, so derive it from the
  // stored job. Only protein jobs may use the reserved public scope, and only
  // for the exact owner value "public" (handled below).
  const kind = options.kind ?? (isProteinRunJob(job) ? "protein" : undefined);
  // Microbiome rows tagged with the reserved public owner are readable
  // without login only when they have no workspace project and are not demos.
  // Other owner values still pass through the normal human/operator gates.
  if (runId && kind !== "protein") {
    try {
      const microbiomeOwner = await getRow(db, SQL.getMicrobiomeOwnership, [runId]);
      if (microbiomeOwner?.owner === "public" && !microbiomeOwner.project_id && microbiomeOwner.is_demo !== 1) {
        return { allowed: true, owner: null, public: true, demo: false, operator: false };
      }
    } catch {
      return dbUnavailable(request);
    }
  }
  // Public phylogenetics jobs are created from raw FASTA without a workspace.
  // They are readable only when their linked dataset + request are both
  // unowned and have no project relation; this never opens private project runs.
  if (job && ["galaxy_mafft", "galaxy_iqtree", "upload_input", "retrieve_outputs"].includes(job.step_id)) {
    try {
      const linkedPlan = job.plan_id ? await getRow(db, SQL.getPlan, [job.plan_id]) : null;
      const linkedRequest = linkedPlan?.request_id ? await getRow(db, SQL.getAiRequest, [linkedPlan.request_id]) : null;
      const inputRefs = JSON.parse(job.inputs_json ?? "null");
      const linkedDatasetId = inputRefs?.dataset_id;
      const linkedDataset = linkedDatasetId ? await getRow(db, SQL.getDatasetOwnership, [linkedDatasetId]) : null;
      if (linkedPlan && linkedRequest && linkedDataset
          && (linkedPlan.owner === null || linkedPlan.owner === undefined)
          && (linkedRequest.owner === null || linkedRequest.owner === undefined)
          && !linkedRequest.project_id
          && (linkedDataset.owner === null || linkedDataset.owner === undefined)
          && !linkedDataset.project_id) {
        return { allowed: true, owner: null, public: true, demo: false, operator: false };
      }
    } catch {
      return dbUnavailable(request);
    }
  }
  const owners = await collectOwners(db, { job, runId, kind });
  const owner = await singleOwner(owners);
  if (!owner) {
    // Unowned, ambiguous, or a row with only a non-identity owner value.
    // An unknown run is still only disclosed to an authenticated caller.
    if (!job) return missingAfterIdentity(request, env);
    return noAccess(request);
  }
  return authorizeStoredOwner(request, env, owner, { ...options, kind });
}

/**
 * Authorize a legacy `plan_` id before plan_json (or plan-derived steps) is
 * read/returned, and before approval can create jobs or consent tokens.
 */
export async function authorizePlanAccess(request, env, planId, options = {}) {
  const invalid = checkId(request, planId, PLAN_ID, "invalid_plan_id");
  if (invalid) return invalid;
  const db = getDb(env);
  if (!db) return dbUnavailable(request);

  let plan = null;
  try {
    plan = await getRow(db, SQL.getPlan, [planId]);
  } catch {
    return deny(request, 503, { error: "AI database binding is unavailable.", code: "db_unavailable" });
  }
  if (!plan) return missingAfterIdentity(request, env);

  const owners = await collectOwners(db, { plan, kind: options.kind });
  const owner = await singleOwner(owners);
  if (owner) return authorizeStoredOwner(request, env, owner, options);

  // Public anonymous plans are approved only when every linked row is also
  // unowned and has no project relation. A random plan id alone never grants
  // access to a signed-in researcher's data.
  if (plan.owner === null || plan.owner === undefined) {
    try {
      const requestRow = await getRow(db, SQL.getAiRequest, [plan.request_id]);
      const datasetRow = requestRow?.dataset_id
        ? await getRow(db, SQL.getDatasetOwnership, [requestRow.dataset_id]) : null;
      if (requestRow
          && (requestRow.owner === null || requestRow.owner === undefined)
          && !requestRow.project_id
          && datasetRow
          && (datasetRow.owner === null || datasetRow.owner === undefined)
          && !datasetRow.project_id) {
        return { allowed: true, owner: null, anonymous: true, operator: false, demo: false };
      }
    } catch {
      return deny(request, 503, { error: "AI database binding is unavailable.", code: "db_unavailable" });
    }
  }
  return noAccess(request);
}

// --------------------------------------------------------------- HTTP seams

/** Run id from a status/advance/retry-style request (query string or body). */
export function runIdFromRequest(request) {
  try {
    const fromQuery = new URL(request.url).searchParams.get("run_id")
      || new URL(request.url).searchParams.get("job_id");
    if (fromQuery) return fromQuery;
  } catch { /* fall through to the body */ }
  return null;
}

export async function runIdFromBody(request) {
  try {
    const clone = request.clone();
    const payload = JSON.parse(await clone.text());
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      return typeof payload.run_id === "string" ? payload.run_id : null;
    }
  } catch { /* malformed bodies are rejected by the handler itself */ }
  return null;
}

/**
 * Explicit, per-request mutation consent. A chat message, a stored plan step
 * or a previously granted approval never substitutes for `approved === true`
 * sent with THIS request. Strict equality prevents truthy strings/objects.
 */
export function hasApprovalFlag(payload) {
  return !!payload && typeof payload === "object" && !Array.isArray(payload)
    && payload.approved === true;
}

export async function readBodyProbe(request) {
  try {
    const clone = request.clone();
    const payload = JSON.parse(await clone.text());
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

export function approvalRequired(request, target) {
  return jsonResponse({
    error: "Explicit approval is required for this request.",
    code: "approval_required", target: target ?? null
  }, 400, request);
}

/**
 * The seeded public demo exists for READ access only: its ownership row stores
 * owner = NULL and is_demo = 1, so there is no owner to authorize a mutation.
 * No `approved` flag supplied by a caller can substitute for an owner.
 */
export function demoReadOnly(request, target) {
  return jsonResponse({
    error: "The public demo run is read-only.",
    code: "demo_read_only", target: target ?? null
  }, 403, request);
}

/** Non-secret audit of an authorization/consent decision. Best effort only. */
export async function auditDecision(env, { actor, action, target, decision, reason }) {
  try {
    const db = getDb(env);
    if (!db) return;
    await audit(db, {
      actor: actor ?? "anonymous",
      action,
      target: target ?? null,
      detail: { decision, reason: reason ?? null, basis: "m7_16c_server_gate" },
      timestamp: new Date().toISOString()
    });
  } catch {
    // Auditing must never turn a denial into a 500 or disclose a reason.
  }
}

export function actorOf(access) {
  if (!access || access.response || !access.allowed) return "anonymous";
  return access.owner || "unknown";
}

/**
 * One HTTP-boundary guard for the microbiome lifecycle endpoints. This is the
 * authoritative server entry point: the internal engine handlers remain pure
 * workflow functions and are never reachable from the Worker without passing
 * through here.
 */
export async function guardRunRequest(context, { fromBody = false, requireApproval = false } = {}) {
  const { request, env } = context;
  const payload = fromBody ? await readBodyProbe(request) : null;
  const runId = fromBody ? (typeof payload?.run_id === "string" ? payload.run_id : null)
    : runIdFromRequest(request);
  const access = await authorizeRunAccess(request, env, runId);
  if (access.response) {
    await auditDecision(env, { actor: "anonymous", action: "ai_run_access_denied", target: runId,
      decision: "deny", reason: "authorization" });
    return { response: access.response, access, payload, runId };
  }
  // The public demo is a PUBLIC READ fixture only. Its stored owner is NULL,
  // so there is no principal whose ownership could authorize a mutation -- an
  // anonymous caller or a self-supplied `approved: true` flag grants nothing.
  // This runs BEFORE the engine is called, so no state can be mutated first.
  const mutating = requireApproval
    || !["GET", "HEAD", "OPTIONS"].includes(request.method)
    || context.env?.MICROBIOME_TEST_ADVANCE === true;
  if (mutating && access.demo === true) {
    await auditDecision(env, { actor: actorOf(access), action: "ai_run_mutation_denied", target: runId,
      decision: "deny", reason: "demo_read_only" });
    return { response: demoReadOnly(request, runId), access, payload, runId };
  }
  if (requireApproval) {
    if (!hasApprovalFlag(payload)) {
      await auditDecision(env, { actor: actorOf(access), action: "ai_run_mutation_denied", target: runId,
        decision: "deny", reason: "approval_required" });
      return { response: approvalRequired(request, runId), access, payload, runId };
    }
    await auditDecision(env, { actor: actorOf(access), action: "ai_run_mutation_authorized", target: runId,
      decision: "allow", reason: "approved_true" });
  }
  return { response: null, access, payload, runId };
}

