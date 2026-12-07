// GET /api/workspace/runs/:id/artifacts — owner-checked, persisted workflow outputs.
import {
  errorResponse, getRow, isPublicId, jsonResponse, parseJson, requireMethod
} from "../../../ai/_lib.js";
import { deriveOwner, getRun, requireDb } from "../../_lib.js";
import { SQL } from "../../../ai/_lib.js";

export async function onRequest(context) {
  const rejected = requireMethod(context.request, "GET", "GET");
  if (rejected) return rejected;
  return handleGetWorkspaceArtifacts(context.request, context.env, context.params?.id);
}

export async function handleGetWorkspaceArtifacts(request, env, runId) {
  const { owner, error: authError } = await deriveOwner(request, env);
  if (authError) return authError;
  if (!isPublicId(runId) || !runId.startsWith("run_")) {
    return errorResponse("Invalid run id.", 400, request);
  }
  const { db, error: dbError } = requireDb(env, request);
  if (dbError) return dbError;
  try {
    const run = await getRun(db, runId, owner);
    if (!run) return errorResponse("Run not found.", 404, request);
    if (run.workflow_id !== "msa-phylogenetics") {
      return errorResponse("This run does not contain phylogenetics artifacts.", 409, request);
    }
    const validation = parseJson(run.validation_json);
    if (run.state !== "succeeded" || !validation || !["pass", "pass_with_warnings"].includes(validation.status)) {
      return errorResponse("Validated phylogenetics outputs are not available for this run.", 409, request);
    }
    const refs = parseJson(run.artifact_refs_json) ?? [];
    const storageRefs = [...new Set(refs
      .filter((item) => item && typeof item.dataset_id === "string" && /^[a-f0-9]{32}$/i.test(item.dataset_id))
      .map((item) => `galaxy:${item.dataset_id}`))];
    if (!storageRefs.length) return jsonResponse({ run_id: runId, artifacts: [] }, 200, request);
    const rows = [];
    for (const storageRef of storageRefs) {
      const row = await getRow(db, SQL.getArtifactByStorageRef, [storageRef]);
      if (row) rows.push(row);
    }
    const artifacts = rows
      .filter((row) => ["alignment", "tree", "report"].includes(row.kind)
        && typeof row.content === "string" && row.content.length <= 256 * 1024)
      .map((row) => ({
        name: row.name,
        kind: row.kind,
        sha256: row.sha256,
        bytes: row.bytes,
        mime: row.mime ?? "text/plain",
        content: row.content
      }));
    return jsonResponse({ run_id: runId, artifacts }, 200, request);
  } catch {
    return errorResponse("Could not read the persisted workflow artifacts.", 500, request);
  }
}
