// M7 provider API shared helpers.
// No framework. All provider traffic is server-side; secrets never reach the
// browser. Provider-specific formats are normalized by the adapters before
// they reach this layer or the platform's validation/evidence gate.

import {
  jsonResponse, errorResponse, preflightResponse, methodError, requireMethod,
  readJsonBody, getDb, insertRow, listRows, getRow, makeId, audit, nowIso,
  agentTokenError, safeString, isPublicId, PROVIDER_DATASET_OWNERSHIP_SQL
} from "../ai/_lib.js";
import {
  authErrorResponse, isAuthUnconfigured, operatorOwner, requireHumanPrincipal, requirePrincipal
} from "../auth/_lib.js";
import { createRegistry } from "../../../providers/registry.js";
import { createGovernor, DEFAULT_ALLOCATION } from "../../../providers/common/governor.js";
import { normalizeProviderError, PROVIDER_IDS, OPERATIONS, EXECUTION_MODE } from "../../../providers/common/contract.js";
// Strict zero-cost routing gate for 9Router; server-only env, never request data.
import { zeroCostGate, inferenceAllowed, ZERO_COST_REASON, ZERO_COST_MESSAGE } from "../../../providers/ninerouter/zero-cost.js";

// Cache-key component. `enabled` + the EXACT zero-cost gate are part of the
// key so a cached health/capability result is NEVER reused when any gate
// input changes (gate opened -> closed or vice versa). No stale `available`.
export function providerGateCacheKey(env, providerId) {
  if (providerId !== "ninerouter") return "n/a";
  const gate = zeroCostGate(env);
  const inference = inferenceAllowed(env);
  const apiKey = String(env?.NINEROUTER_API_KEY ?? "");
  const baseUrl = String(env?.NINEROUTER_BASE_URL ?? "");
  const configured = Boolean(baseUrl && apiKey);
  return [
    `enabled=${env?.NINEROUTER_ENABLED === "true"}`,
    `configured=${configured}`,
    `model=${String(env?.NINEROUTER_MODEL ?? "")}`,
    `verified=${gate.checks.zero_cost_verified}`,
    `policy=${gate.checks.zero_cost_policy}`,
    `model_auto=${gate.checks.model_auto}`,
    `satisfied=${inference.satisfied}`,
    `mode=${inference.mode}`,
    `paid_authorized=${inference.paid_authorized}`,
    `keyfp=${keyFingerprint(apiKey)}`,
    `base=${baseUrl}`
  ].join(",");
}

// Non-secret, non-reversible fingerprint of a server-only key for cache
// invalidation. NEVER returns or reveals the raw key. FNV-1a 32-bit.
function keyFingerprint(secret) {
  if (!secret) return "none";
  let hash = 0x811c9dc5;
  for (let index = 0; index < secret.length; index += 1) {
    hash ^= secret.charCodeAt(index);
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return `k${hash.toString(16).padStart(8, "0")}`;
}

export {
  jsonResponse, errorResponse, preflightResponse, methodError, requireMethod,
  readJsonBody, audit, nowIso, safeString, isPublicId, PROVIDER_IDS, OPERATIONS,
  DEFAULT_ALLOCATION
};

// Migration 0007 tables. Kept local to this module so the M6 SQL_META/fake D1
// remains untouched. New tests use a purpose-built fake that understands these.
export const PROVIDER_SQL = {
  getGovernorState: "SELECT state_json FROM provider_governor_state WHERE singleton = ?",
  putGovernorState: "INSERT INTO provider_governor_state (singleton, state_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at",
  insertProviderJob: "INSERT INTO provider_jobs (public_id, provider, tool_id, operation, status, provider_job_id, reservation_id, dataset_id, input_hash, byte_count, consent_id, transfer_id, params_json, created_at, finished_at, owner) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  getProviderJob: "SELECT * FROM provider_jobs WHERE public_id = ?",
  updateProviderJob: "UPDATE provider_jobs SET status = ?, finished_at = ?, detail_json = ? WHERE public_id = ?",
  insertTransfer: "INSERT INTO provider_transfers (public_id, dataset_id, source, destination, input_hash, byte_count, consent_id, operation, status, created_at, expires_at, deleted_at, owner) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  getTransfer: "SELECT * FROM provider_transfers WHERE public_id = ?",
  listTransfers: "SELECT * FROM provider_transfers ORDER BY created_at DESC LIMIT ?",
  insertConsentRecord: "INSERT INTO provider_consents (public_id, dataset_id, provider, destination, scope_json, granted, created_at, expires_at, owner, dataset_sha256, operation, transfer_scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  getConsentRecord: "SELECT * FROM provider_consents WHERE public_id = ?",
  // Single-use consent: after a successful submission the record is spent, so
  // the same consent cannot authorize a second external transfer.
  consumeConsent: "UPDATE provider_consents SET granted = 0, used_at = ? WHERE public_id = ? AND granted = 1",
  insertArtifactRecord: "INSERT INTO provider_artifacts (public_id, dataset_id, object_key, filename, mime, sha256, bytes, status, created_at, deleted_at, owner) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  getArtifactRecord: "SELECT * FROM provider_artifacts WHERE public_id = ?",
  markArtifactDeleted: "UPDATE provider_artifacts SET status = ?, deleted_at = ? WHERE public_id = ?",
  listGovernorAlerts: "SELECT * FROM governor_alerts ORDER BY at DESC LIMIT ?",
  // M7.15 ownership + consent binding + artifact quota. Additive columns come
  // from migration 0015; existing rows keep NULL and simply match nothing.
  getDatasetByPublicId: "SELECT * FROM datasets WHERE public_id = ?",
  // M7.21.3 authoritative-owner reads must not pull the stored FASTA. sha256 is
  // included because callers bind it into dataset/provider consent records;
  // fasta_text/storage_ref/content/sequence are deliberately excluded.
  getDatasetOwnership: PROVIDER_DATASET_OWNERSHIP_SQL,
  getProjectByPublicId: "SELECT * FROM projects WHERE public_id = ?",
  countOwnerStoredArtifacts: "SELECT COUNT(*) AS n FROM provider_artifacts WHERE owner = ? AND status = 'stored'",
  sumOwnerStoredArtifactBytes: "SELECT COALESCE(SUM(bytes), 0) AS n FROM provider_artifacts WHERE owner = ? AND status = 'stored'",
  countOwnerPendingUploads: "SELECT COUNT(*) AS n FROM artifact_upload_ledger WHERE owner = ? AND status = 'pending'",
  sumOwnerPendingUploadBytes: "SELECT COALESCE(SUM(bytes), 0) AS n FROM artifact_upload_ledger WHERE owner = ? AND status = 'pending'",
  insertUploadLedger: "INSERT INTO artifact_upload_ledger (id, owner, dataset_id, artifact_id, bytes, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  updateUploadLedgerStatus: "UPDATE artifact_upload_ledger SET status = ? WHERE artifact_id = ?"
};

const registryCache = new Map();
const GOVERNOR_STATE_KEY = "singleton";
const CAPABILITIES_TTL_MS = 5 * 60 * 1000;

export function createGovernorStorage(env) {
  const db = getDb(env);
  return {
    async load() {
      if (!db) throw new Error("D1 binding is unavailable.");
      const row = await getRow(db, PROVIDER_SQL.getGovernorState, [GOVERNOR_STATE_KEY]);
      if (!row?.state_json) return null;
      try { return JSON.parse(row.state_json); } catch { return null; }
    },
    async save(state) {
      if (!db) throw new Error("D1 binding is unavailable.");
      await insertRow(db, PROVIDER_SQL.putGovernorState, [GOVERNOR_STATE_KEY, JSON.stringify(state), nowIso()]);
      return state;
    }
  };
}

export function getGovernor(env) {
  if (!env || !getDb(env)) throw new Error("D1 binding is unavailable.");
  return createGovernor({
    storage: createGovernorStorage(env),
    onAlert: (entry) => {
      // Alerts are advisory and must never break a job. Persist best-effort.
      try {
        const db = getDb(env);
        if (db) {
          void insertRow(db, "INSERT INTO governor_alerts (public_id, provider, unit, category, ratio, kind, at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
            makeId("gal"), entry.provider, entry.unit, entry.category ?? null, entry.ratio ?? null, entry.kind, entry.at
          ]).catch(() => {});
        }
      } catch { /* advisory only */ }
    }
  });
}

export function getRegistry(env, deps = {}) {
  const key = `${String(env?.GALAXY_BASE_URL ?? "")}|${String(env?.SMARTSBIO_BASE_URL ?? "")}|${String(env?.NINEROUTER_BASE_URL ?? "")}|${providerGateCacheKey(env, "ninerouter")}`;
  const cached = registryCache.get(key);
  if (cached) return cached.registry;
  const registry = createRegistry(env, deps);
  registryCache.set(key, { registry, at: Date.now() });
  return registry;
}

// Capability discovery is metadata-only and cached briefly so the UI never
// triggers uploads or repeated network calls merely to list tools.
export async function getCachedCapabilities(registry, providerId, env) {
  const key = `${providerId}|${String(env?.GALAXY_BASE_URL ?? "")}|${String(env?.NINEROUTER_BASE_URL ?? "")}|${providerGateCacheKey(env, providerId)}`;
  // Never reuse a cached `available` when the zero-cost gate is not currently
  // satisfied; fail closed with no discovery and no stale tools.
  if (providerId === "ninerouter" && !inferenceAllowed(env).satisfied) {
    return { provider: providerId, availability: "unavailable", reason: ZERO_COST_REASON, operations: [], tools: [], workflows: [], discovery_mode: "unavailable", executable: false };
  }
  const hit = registryCache.get(`caps:${key}`);
  if (hit && Date.now() - hit.at < CAPABILITIES_TTL_MS) return hit.value;
  const provider = registry.getProvider(providerId);
  // Pass current server env so the adapter re-checks the gate on this call;
  // never reuse a stale cached `available`.
  const value = provider ? await provider.getCapabilities({ fetch: env?.FETCH_IMPL, env }) : null;
  registryCache.set(`caps:${key}`, { value, at: Date.now() });
  return value;
}

// Health checks are cached briefly so a list request cannot trigger repeated
// live calls to every provider.
export async function getCachedHealth(provider, id, env) {
  const key = `health:${id}|${String(env?.GALAXY_BASE_URL ?? "")}|${String(env?.NINEROUTER_BASE_URL ?? "")}|${providerGateCacheKey(env, id)}`;
  // Never reuse cached health/available when the zero-cost gate is not
  // currently satisfied; no network call, honest blocked result.
  if (id === "ninerouter" && !inferenceAllowed(env).satisfied) {
    return { provider: id, ok: false, status: "unavailable", reason: ZERO_COST_REASON, available: false, error: null };
  }
  const hit = registryCache.get(key);
  if (hit && Date.now() - hit.at < 60 * 1000) return hit.value;
  const value = await provider.healthCheck({ fetch: env?.FETCH_IMPL, env });
  registryCache.set(key, { value, at: Date.now() });
  return value;
}

export function typedProviderError(message, status, request, provider, detail = {}) {
  return errorResponse(message, status, request, {
    "X-Provider": String(provider ?? "unknown"),
    "X-Error-Detail": JSON.stringify({ provider, ...detail })
  });
}

export function normalizeForApi(provider, error, request, env = {}) {
  const normalized = normalizeProviderError(provider, error, { env });
  const detail = { code: normalized.code, retryable: normalized.retryable };
  // Safe upstream diagnostic (allowlisted, sanitized) rides along in
  // X-Error-Detail; `code` semantics are unchanged. Absent => no key.
  if (normalized.diagnostic) detail.diagnostic = normalized.diagnostic;
  return typedProviderError(normalized.message, normalized.status >= 400 && normalized.status < 600 ? normalized.status : 502, request, provider, detail);
}

const ENABLED_FLAG = Object.freeze({
  galaxy: "GALAXY_ENABLED",
  smartsbio: "SMARTSBIO_ENABLED",
  ninerouter: "NINEROUTER_ENABLED"
});

export function isEnabled(env, providerId) {
  return env?.[ENABLED_FLAG[providerId] ?? "__never__"] === "true";
}

// Public provider-discovery endpoints are intentionally readable, but an
// anonymous caller gets ONLY the static, disclosure-safe catalog below: no live
// health/capability/limit/usage network call, no upstream error text, no
// discovered_at/source URLs and no governor/alert data. Verified humans keep
// the existing full discovery view. An operator token is not a human view.
export const PUBLIC_PROVIDER_NOTICE =
  "Public capability view: static registration metadata only. Sign in with a verified human session for live discovery.";

export async function isPublicProviderViewer(request, env) {
  let principal;
  try {
    principal = await requireHumanPrincipal(request, env);
  } catch {
    return true; // fail closed to the static view
  }
  return !principal || principal.kind !== "human" || !principal.owner;
}

export function publicProviderEntry(id) {
  // No enabled flag and no state-derived availability: neither the boolean nor
  // an equivalent enabled-state indicator is disclosed to anonymous callers.
  // The availability label is a fixed neutral value, not a config reflection.
  return {
    id,
    availability: "unknown",
    health: null,
    operations: [],
    tools: [],
    workflows: [],
    discovery_mode: "unavailable"
  };
}

export function requireEnabled(registry, providerId, request, env) {
  const provider = registry.getProvider(providerId);
  if (!provider) return typedProviderError(`Unknown provider: ${providerId}`, 404, request, providerId);
  if (!isEnabled(env, providerId)) {
    return typedProviderError(`Provider '${providerId}' is disabled.`, 403, request, providerId, { reason: "feature_flag_disabled" });
  }
  // Reviewer fix: a provider that is not CONFIGURED (missing base URL /
  // credential) must not pass the gate or trigger a network attempt. Fresh
  // check; no captured snapshot; no secret value is read or exposed.
  if (typeof provider.config === "function") {
    let providerConfigured = true;
    try { providerConfigured = provider.config()?.configured !== false; } catch { providerConfigured = false; }
    if (!providerConfigured) {
      return typedProviderError(`Provider '${providerId}' is not configured.`, 503, request, providerId, { reason: "provider_unconfigured" });
    }
  }
  // Central strict zero-cost gate for 9Router. Applies to every chat / plan /
  // stream / job / model-discovery caller that goes through this gate AND to
  // orchestration. Blocked before any provider call; no paid fallback; a
  // request can never satisfy it. Honest typed reason `zero_cost_unverified`.
  if (providerId === "ninerouter" && !inferenceAllowed(env).satisfied) {
    return typedProviderError(ZERO_COST_MESSAGE, 403, request, providerId, { reason: ZERO_COST_REASON, code: ZERO_COST_REASON });
  }
  return null;
}

export function requireOwner(request, env) {
  return agentTokenError(request, env);
}

// M7.21.2: shared gate for the three /api/providers/jobs/:id routes. Reuses
// requirePrincipal and requireEnabled; no new identity model. The stored owner
// decides which principal KIND may proceed: human-owned jobs are readable only
// by the verified human session that owns them, operator-owned jobs only by the
// independently authenticated operator token with the same derived owner.
// A human session is never promoted to an operator and vice versa. Denials are
// neutral 404s so job ids/providers are never disclosed across owners.
export async function authorizeProviderJob(request, env, id) {
  const principal = await requirePrincipal(request, env);
  if (isAuthUnconfigured(principal)) return { response: authErrorResponse(request, principal) };
  if (!principal) return { response: errorResponse("Authentication required.", 401, request) };

  const db = getDb(env);
  if (!db) return { response: errorResponse("D1 binding is unavailable.", 503, request) };
  let row;
  try {
    row = await getRow(db, PROVIDER_SQL.getProviderJob, [String(id ?? "")]);
  } catch {
    return { response: errorResponse("D1 binding is unavailable.", 503, request) };
  }
  if (!row) return { response: errorResponse("Provider job not found.", 404, request) };

  // Ownership FIRST: a cross-owner probe must not learn the provider's flag or
  // identity, so the neutral 404 takes precedence over requireEnabled.
  const owner = String(row.owner ?? "");
  let allowed = false;
  if (owner.startsWith("usr_")) {
    allowed = principal.kind === "human" && principal.owner === owner;
  } else if (owner.startsWith("owner_")) {
    let expected = null;
    try { expected = await operatorOwner(env.AI_AGENT_TOKEN); } catch { expected = null; }
    allowed = principal.kind === "operator" && !!expected && principal.owner === owner && expected === owner;
  }
  if (!allowed) return { response: errorResponse("Provider job not found.", 404, request) };

  // No provider status/artifact/cancel call may happen before this check.
  const registry = getRegistry(env, { fetch: env?.FETCH_IMPL });
  const disabled = requireEnabled(registry, row.provider, request, env);
  if (disabled) return { response: disabled };

  return { row, db, registry, principal };
}

// M7.15: operator-only routes (transfers, budget, emergency-stop, agent
// polling). Unchanged operator credential; constant-time; never a human
// session. `requireOperator` is the explicit name; `requireOwner` is kept as
// an alias for existing callers.
export function requireOperator(request, env) {
  return agentTokenError(request, env);
}

// Best-effort in-memory abuse control for public, budget-consuming endpoints.
// Worker isolates are ephemeral, so this is NOT a durable quota: real public
// release requires per-user authentication (see DATA_TRANSFER_AND_PRIVACY.md).
const rateBuckets = new Map();
export function rateLimit(request, scope, limit, windowMs) {
  const forwarded = request?.headers?.get?.("CF-Connecting-IP") ?? request?.headers?.get?.("X-Forwarded-For") ?? "unknown";
  const key = `${scope}:${String(forwarded).slice(0, 100)}`;
  const now = Date.now();
  const hits = (rateBuckets.get(key) ?? []).filter((at) => now - at < windowMs);
  if (hits.length >= limit) {
    return errorResponse("Rate limit exceeded.", 429, request, { "Retry-After": "60" });
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 5000) {
    for (const [storedKey, value] of rateBuckets) {
      if (!value.some((at) => now - at < windowMs)) rateBuckets.delete(storedKey);
    }
  }
  return null;
}

export async function writeAudit(db, action, target, detail = {}, idFactory, timestamp) {
  await audit(db, { actor: "provider-api", action, target, detail, idFactory, timestamp });
}

export function executionMode(env) {
  return env?.AI_EXECUTION_MODE === "mock" ? EXECUTION_MODE.MOCK : EXECUTION_MODE.REAL;
}

export function providerPayload(request, env, extra = {}) {
  return { execution_mode: executionMode(env), generated_at: nowIso(), ...extra };
}

// M7.15 ownership check. A dataset is usable only if it exists
// (datasets.public_id == datasetId), is owned by the principal
// (datasets.owner == owner), and -- when it names a project -- that project
// exists and is owned by the principal (projects.owner == owner). Arbitrary or
// cross-user dataset ids are rejected. Fails closed on any store error.
export async function verifyOwnedDataset(db, datasetId, owner) {
  if (!db) return { dataset: null, error: "D1 binding is unavailable." };
  let dataset;
  try {
    dataset = await getRow(db, PROVIDER_SQL.getDatasetOwnership, [datasetId]);
  } catch {
    return { dataset: null, error: "Dataset store is unavailable." };
  }
  if (!dataset) return { dataset: null, error: "Dataset not found." };
  if (String(dataset.owner ?? "") !== String(owner)) {
    return { dataset: null, error: "Dataset is not owned by the authenticated principal." };
  }
  if (dataset.project_id) {
    let project;
    try {
      project = await getRow(db, PROVIDER_SQL.getProjectByPublicId, [dataset.project_id]);
    } catch {
      return { dataset: null, error: "Project store is unavailable." };
    }
    if (!project) return { dataset: null, error: "Dataset project not found." };
    if (String(project.owner ?? "") !== String(owner)) {
      return { dataset: null, error: "Dataset project is not owned by the authenticated principal." };
    }
  }
  return { dataset, error: null };
}
