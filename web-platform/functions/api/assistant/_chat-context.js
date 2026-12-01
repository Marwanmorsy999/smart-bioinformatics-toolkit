// Best-effort, owner-scoped PROJECT CONTEXT injection for /api/assistant/chat.
//
// `project_context` carries only a public project (proj_<16 hex>) or dataset
// (ds_<16 hex>) id. Owner comes ONLY from the server-verified principal; a
// request can never assert ownership. No dataset bytes, storage references,
// digests, owner ids, secrets, emails or raw rows are read or sent to the
// model. Any failure (no DB, cross-owner, unknown id, store fault) simply
// yields NO injected context: chat still works and nothing is invented. This
// context is metadata only — it is not a measurement, not a scientific result,
// not approval and not consent. Verified scientific results stay separate
// from AI hypotheses; nothing here upgrades a claim.

import { getDb, getRow, listRows, safeString, SQL, PROVIDER_DATASET_OWNERSHIP_SQL } from "../ai/_lib.js";
import { listCatalog, TOOL_CATALOG_VERSION } from "../../../providers/tools/registry.js";

const PROJECT_RE = /^proj_[0-9a-f]{16}$/;
const DATASET_RE = /^ds_[0-9a-f]{16}$/;
export const MAX_CHAT_CONTEXT_CHARS = 4000;

function scrub(value, max) {
  return safeString(value, max)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[digest]")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .slice(0, max);
}

/**
 * @returns {Promise<string|null>} a bounded JSON string or null.
 */
export async function loadChatProjectContextText(request, env, owner, projectContext) {
  try {
    if (typeof projectContext !== "string" || !owner) return null;
    const db = getDb(env);
    if (!db) return null;
    let projectId = null;
    if (PROJECT_RE.test(projectContext)) {
      projectId = projectContext;
    } else if (DATASET_RE.test(projectContext)) {
      const row = await getRow(db, PROVIDER_DATASET_OWNERSHIP_SQL, [projectContext]);
      // Never cross owners; never read dataset bytes.
      if (!row || String(row.owner ?? "") !== String(owner)) return null;
      projectId = row.project_id ? String(row.project_id) : null;
      if (!projectId || !PROJECT_RE.test(projectId)) return null;
    } else {
      return null;
    }

    const project = await getRow(db, SQL.getWorkspaceProject, [projectId, owner]);
    if (!project) return null;
    const [datasets, runs] = await Promise.all([
      listRows(db, SQL.listDatasetsForProject, [projectId, owner]),
      listRows(db, SQL.listRunsForProject, [projectId, owner])
    ]);

    const advertised = listCatalog().filter((entry) => entry?.available === true);
    const context = {
      project: {
        id: scrub(project.public_id ?? project.id, 120),
        name: scrub(project.name, 160),
        scientific_objective: scrub(project.scientific_objective, 300),
        status: scrub(project.status, 80),
        dataset_count: datasets.length,
        run_count: runs.length
      },
      datasets: datasets.slice(0, 50).map((item) => ({
        id: scrub(item?.public_id ?? item?.id, 120),
        filename: scrub(item?.filename, 160),
        file_format: scrub(item?.file_format, 80),
        validation_state: scrub(item?.validation_state, 80)
      })),
      runs: runs.slice(0, 50).map((item) => ({
        id: scrub(item?.public_id ?? item?.id, 120),
        state: scrub(item?.state, 80),
        workflow_id: scrub(item?.workflow_id, 120)
      })),
      advertised_tools: advertised.slice(0, 40).map((entry) => ({
        id: scrub(entry.id, 120),
        scientific_purpose: scrub(entry.scientific_purpose, 240)
      })),
      catalog_version: TOOL_CATALOG_VERSION,
      notice: "Owner-scoped metadata only, supplied by server workspace APIs. Not a measurement, scientific result, approval or consent grant. Verified scientific results are separate from AI hypotheses."
    };
    let text = JSON.stringify(context);
    if (text.length > MAX_CHAT_CONTEXT_CHARS) text = text.slice(0, MAX_CHAT_CONTEXT_CHARS);
    return text;
  } catch {
    return null; // recoverable: no injected context, nothing fabricated
  }
}
