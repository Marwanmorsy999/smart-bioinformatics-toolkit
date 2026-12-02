// M7.18 shared, owner-scoped research context loader.
//
// This module is deliberately read-only. It reuses the one existing owner
// derivation and workspace DTOs; it never reads FASTA bytes, resolves a
// storage reference, reads a secret, or returns an owner digest. A caller can
// only ever load a project that its own verified principal owns.

import {
  SQL, getDb, listRows, errorResponse, nowIso
} from "../ai/_lib.js";
import {
  deriveOwner, getProject, toProjectDto, toDatasetDto, toRunSummary
} from "../workspace/_lib.js";
// Strict zero-cost routing gate; server-only env.
import { zeroCostGate, ZERO_COST_REASON } from "../../../providers/ninerouter/zero-cost.js";

export const PROJECT_ID_PATTERN = /^proj_[0-9a-f]{16}$/;

// Configuration-only provider status. It never performs discovery or contacts
// a provider; it only reports what the deployment has actually enabled. The
// live availability check remains the existing /api/assistant/status endpoint.
export const PROVIDER_STATUS = Object.freeze({
  available: false,
  reason: "no_enabled_llm_provider"
});

export function providerStatusFromEnv(env) {
  if (env?.NINEROUTER_ENABLED !== "true") return { ...PROVIDER_STATUS };
  const configured = Boolean(String(env?.NINEROUTER_BASE_URL ?? "").trim()
    && String(env?.NINEROUTER_API_KEY ?? "").trim());
  if (!configured) return { available: false, reason: "missing_configuration" };
  // Strict zero-cost routing: honest availability requires the central gate.
  // This still performs no discovery call; it never claims live availability.
  if (!zeroCostGate(env).satisfied) return { available: false, reason: ZERO_COST_REASON, detail: "configuration_only" };
  return { available: true, reason: null, detail: "configuration_only" };
}

export const RESEARCH_NOTICE = Object.freeze([
  "Project-aware research guidance; no scientific value is invented and nothing is executed by these endpoints.",
  "Scientific values come only from owner-scoped project DTOs and genuine stored results; no measurement is inferred from a question.",
  "Model-generated phrasing, when a provider is explicitly enabled, is unverified and is not scientific evidence, approval or consent; plans require the existing approval UI and external egress requires separate scoped consent."
].join(" "));

export function isValidProjectId(value) {
  return typeof value === "string" && PROJECT_ID_PATTERN.test(value);
}

/**
 * Load a bounded, owner-scoped research context.
 *
 * @param {object} options
 * @param {string} [options.owner] Server-verified owner supplied only by an
 *   internal caller that has already required a human principal. It is never
 *   taken from the request body or headers.
 * @returns {Promise<{ context?: object, owner?: string, error?: Response }>}
 *   Exactly one of `context` or `error` is present.
 */
export async function loadResearchContext(request, env, { projectId, owner: verifiedOwner } = {}) {
  if (!isValidProjectId(projectId)) {
    return { error: errorResponse("project must be a valid proj_<16 hex> id.", 400, request) };
  }

  // Human session first, operator token fallback; both are verified before a
  // single project row is read. An unconfigured auth cookie fails closed.
  // A caller that has already verified a human principal passes its server-
  // derived owner explicitly so the operator fallback cannot be used later.
  let owner = verifiedOwner;
  if (!owner) {
    const derived = await deriveOwner(request, env);
    if (derived.error) return { error: derived.error };
    owner = derived.owner;
  }

  const db = getDb(env);
  if (!db) {
    return { error: errorResponse("Workspace database binding is unavailable.", 503, request) };
  }

  let project;
  let datasets;
  let runs;
  try {
    project = await getProject(db, projectId, owner);
    if (!project) return { error: errorResponse("Project not found.", 404, request) };
    [datasets, runs] = await Promise.all([
      listRows(db, SQL.listDatasetsForProject, [projectId, owner]),
      listRows(db, SQL.listRunsForProject, [projectId, owner])
    ]);
  } catch {
    return { error: errorResponse("Could not read the research context.", 500, request) };
  }

  // DTO projection only. No raw row is returned to a caller.
  const context = {
    access: owner.startsWith("usr_") ? "human_session" : "operator_token",
    project: toProjectDto(project, { dataset_count: datasets.length, run_count: runs.length }),
    datasets: datasets.map((row) => toDatasetDto(row)),
    runs: runs.map((row) => toRunSummary(row)),
    // Configuration truth only; no discovery call and no invented availability.
    provider: providerStatusFromEnv(env),
    generated_at: nowIso(),
    notice: RESEARCH_NOTICE
  };
  return { context, owner };
}
