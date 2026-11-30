// M7.22b GET /api/workflow — a thin, READ-ONLY composition surface.
// It only reads owner-pinned workspace rows through the existing SQL and
// reports real AI/provider status through the existing helpers. It never
// submits a job, enables a provider, writes a row, calls a model or invents a
// result. No existing functional endpoint is duplicated here.

import {
  SQL, errorResponse, jsonResponse, methodError, preflightResponse,
  getRow, listRows, nowIso, envExecutionMode
} from "../ai/_lib.js";
import { deriveOwner, requireDb } from "../workspace/_lib.js";
import { onOrchestrationStatus } from "../assistant/orchestration.js";
import { isEnabled } from "../providers/_lib.js";
import { buildWorkflowJourney } from "./_lib.js";

const PROJECT_RE = /^proj_[0-9a-f]{16}$/;
const DATASET_RE = /^ds_[0-9a-f]{16}$/;
const RUN_RE = /^(job|run)_[0-9a-f]{16}$/;
const VALIDATION_STATES = new Set(["unvalidated", "pending", "passed", "warn", "failed"]);
const PROVIDER_IDS = ["galaxy", "smartsbio", "ninerouter"];
const MAX_PROJECTS = 200;

function datasetView(row) {
  return {
    id: String(row.public_id ?? ""),
    filename: String(row.filename ?? ""),
    file_format: row.file_format ?? null,
    // Copied verbatim from the stored row when it is one of the real states.
    validation_state: VALIDATION_STATES.has(row.validation_state) ? row.validation_state : "unvalidated",
    size_bytes: Number.isFinite(row.size_bytes) ? row.size_bytes : 0,
    source: row.source ?? null
  };
}

function runView(row) {
  return {
    id: String(row.public_id ?? ""),
    workflow_id: String(row.workflow_id ?? ""),
    state: String(row.state ?? "draft"),
    execution_mode: String(row.execution_mode ?? "real")
  };
}

// Every statement below pins owner with an equality predicate. These shared
// statements use SELECT *, so dataset body/hash/storage columns are fetched,
// but they are NOT PROJECTED INTO THE DTO: no raw row or such field reaches
// the builder or a caller.
async function readWorkspace(request, db, owner, projectId) {
  const projectRows = await listRows(db, SQL.listProjectsByOwner, [owner]);
  const projects = await Promise.all(projectRows.slice(0, MAX_PROJECTS).map(async (row) => {
    const [datasetRows, runRows] = await Promise.all([
      listRows(db, SQL.listDatasetsForProject, [row.public_id, owner]),
      listRows(db, SQL.listRunsForProject, [row.public_id, owner])
    ]);
    return {
      id: String(row.public_id ?? ""),
      name: String(row.name ?? ""),
      status: String(row.status ?? "active"),
      dataset_count: datasetRows.length,
      run_count: runRows.length
    };
  }));

  if (!projectId) return { projects, project: null, datasets: [], runs: [] };

  const row = await getRow(db, SQL.getWorkspaceProject, [projectId, owner]);
  // A cross-owner or unknown id is a neutral 404: no existence signal leaks.
  if (!row) return { error: errorResponse("Project not found.", 404, request) };

  const [datasetRows, runRows] = await Promise.all([
    listRows(db, SQL.listDatasetsForProject, [projectId, owner]),
    listRows(db, SQL.listRunsForProject, [projectId, owner])
  ]);
  return {
    projects,
    project: {
      id: String(row.public_id ?? ""),
      name: String(row.name ?? ""),
      scientific_objective: row.scientific_objective ?? null,
      status: String(row.status ?? "active"),
      dataset_count: datasetRows.length,
      run_count: runRows.length
    },
    datasets: datasetRows.map(datasetView),
    runs: runRows.map(runView)
  };
}

// Reuse the existing orchestration status implementation for REAL AI state.
// No deps/test double is injected: with the deployment's flags it reports the
// genuine disabled reason and performs zero outbound calls.
async function readAiStatus(request, env) {
  try {
    const response = await onOrchestrationStatus({ request, env, deps: {}, params: {} });
    if (!response || typeof response.json !== "function") return null;
    const body = await response.json();
    if (!body || typeof body !== "object") return null;
    return {
      available: body.available === true && body.test_double !== true,
      reason: typeof body.reason === "string" ? body.reason : null,
      detail: typeof body.detail === "string" ? body.detail : null,
      test_double: body.test_double === true
    };
  } catch {
    return null;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return preflightResponse(request);
  if (request.method !== "GET") return methodError(request, "GET");

  let params;
  try {
    const url = new URL(request.url);
    params = {
      project: url.searchParams.get("project"),
      dataset: url.searchParams.get("dataset"),
      run: url.searchParams.get("run")
    };
  } catch {
    return errorResponse("Invalid request URL.", 400, request);
  }
  if (params.project !== null && !PROJECT_RE.test(params.project)) {
    return errorResponse("project must be a valid proj_<16 hex> id.", 400, request);
  }
  if (params.dataset !== null && !DATASET_RE.test(params.dataset)) {
    return errorResponse("dataset must be a valid ds_<16 hex> id.", 400, request);
  }
  if (params.run !== null && !RUN_RE.test(params.run)) {
    return errorResponse("run must be a valid job_ or run_ <16 hex> id.", 400, request);
  }

  // Human session first, then the existing operator token; anonymous fails.
  const { owner, error: ownerError } = await deriveOwner(request, env);
  if (ownerError) return ownerError;
  const { db, error: dbError } = requireDb(env, request);
  if (dbError) return dbError;

  let data;
  try {
    data = await readWorkspace(request, db, owner, params.project);
  } catch {
    return errorResponse("Could not read the workflow context.", 500, request);
  }
  if (data.error) return data.error;

  const aiStatus = await readAiStatus(request, env);
  const providers = PROVIDER_IDS.map((id) => ({ id, enabled: isEnabled(env, id) === true }));

  const body = buildWorkflowJourney({
    ownerKind: owner.startsWith("usr_") ? "human_session" : "operator_token",
    project: data.project,
    projects: data.projects,
    datasets: data.datasets,
    runs: data.runs,
    aiStatus,
    providers,
    executionMode: envExecutionMode(env),
    requestedDataset: params.dataset,
    requestedRun: params.run,
    generatedAt: nowIso()
  });
  return jsonResponse(body, 200, request);
}

export default { onRequest };
