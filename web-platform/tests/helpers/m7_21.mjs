// M7.21 offline test helpers. All humans are real Better Auth sessions in an
// in-memory SQLite DB; all provider calls go through labelled test doubles.
// The fetch stub throws if anything tries to leave the process.

import { createFakeD1AI, mockAIEnv } from "./fake-d1.mjs";
import { humanSession, humanHeaders } from "./human-session.js";
import { createGovernor } from "../../providers/common/governor.js";
import { createMemoryStorage } from "../../providers/common/contract.js";

export const AGENT_TOKEN = "m721-orchestration-agent-token";
export const PROJECT_A = "proj_a1b2c3d4e5f60718";
export const PROJECT_B = "proj_ffeeddccbbaa9988";
export const DATASET_A = "ds_0123456789abcdef";
export const RUN_A = "run_1234567890abcdef";

export function outboundRecords() {
  const records = [];
  const fetchImpl = async (...args) => {
    records.push(args);
    throw new Error("OUTBOUND_FETCH_FORBIDDEN");
  };
  return { records, fetchImpl };
}

export function makeEnv(fetchImpl) {
  return {
    ...mockAIEnv(null, AGENT_TOKEN),
    FETCH_IMPL: fetchImpl,
    NINEROUTER_TIMEOUT: "1"
    // NINEROUTER_ENABLED is deliberately left unset here. Tests that exercise
    // the enabled path set it locally AND inject an explicitly labelled
    // offline test double; no real provider is ever contacted.
  };
}

// Strict zero-cost gate synthesis for OFFLINE labelled test doubles only.
// No inference, no network; attests nothing about any real upstream router.
export const DOUBLE_ENV_FLAG = {
  NINEROUTER_ENABLED: "true",
  NINEROUTER_ZERO_COST_VERIFIED: "true",
  NINEROUTER_ZERO_COST_POLICY: "zero-cost-only",
  NINEROUTER_MODEL: "auto"
};

function iso() {
  return "2026-11-29T00:00:00.000Z";
}

export function seedFor(owner, { includeDataset = true, includeRun = true } = {}) {
  return {
    projects: [{
      public_id: PROJECT_A, name: "Orchestration project", owner,
      description: "Metadata-only project for offline orchestration tests.",
      scientific_objective: "Study documented associations and profiling readiness.",
      status: "active", settings_json: "{}", created_at: iso(), updated_at: iso()
    }, {
      public_id: PROJECT_B, name: "Other owner project", owner: "usr_other-human",
      description: "Must never be visible to the first researcher.",
      scientific_objective: null, status: "active", settings_json: "{}",
      created_at: iso(), updated_at: iso()
    }],
    datasets: includeDataset ? [{
      public_id: DATASET_A, project_id: PROJECT_A, owner,
      filename: "samples.fasta", sha256: "f".repeat(64),
      size_bytes: 987654, mime: "text/plain", file_format: "fasta",
      source: "private-upload", validation_state: "validated",
      storage_ref: "r2://private-bucket/secret-samples.fasta",
      provider_history_ref: null, fasta_text: ">secret\nACGTACGT",
      uploaded_at: iso(), created_at: iso(), is_demo: 0
    }] : [],
    workspace_runs: includeRun ? [{
      public_id: RUN_A, project_id: PROJECT_A, owner,
      workflow_id: "16s-rrna-identification", workflow_version: "1.0.0",
      objective: null, input_datasets_json: JSON.stringify([DATASET_A]),
      params_json: "{}", execution_provider: null, execution_mode: "real",
      state: "planned", created_at: iso(), completed_at: null,
      steps_json: "[]", artifact_refs_json: "[]", validation_json: "{}",
      provenance_json: "null", error_json: "null", is_demo: 0
    }] : []
  };
}

export async function setup({ label = "m721-human", seed = seedFor } = {}) {
  const { records, fetchImpl } = outboundRecords();
  const env = makeEnv(fetchImpl);
  const session = await humanSession(env, { label });
  const dbSeed = seed(session.owner);
  const { db, state } = createFakeD1AI(dbSeed);
  env.AI_DB = db;
  return { env, db, state, session, records, fetchImpl };
}

export async function secondHuman(fetchImpl, db, label = "m721-human-b") {
  const env = makeEnv(fetchImpl);
  const session = await humanSession(env, { label });
  // Both researchers see the same APPLICATION database; only the verified
  // cookie differs. Auth tables stay in this env's own SQLite binding.
  env.AI_DB = db;
  return { env, session, headers: humanHeaders(session) };
}

export function makeContext(env, { method = "GET", path = "/api/assistant/orchestration/status", body, headers = {}, deps = {}, session = null } = {}) {
  const allHeaders = { "Content-Type": "application/json", ...headers };
  if (session) Object.assign(allHeaders, humanHeaders(session));
  const options = { method, headers: allHeaders };
  if (body !== undefined) options.body = JSON.stringify(body);
  return {
    request: new Request(`https://orchestration.test${path}`, options),
    env, params: {}, deps
  };
}

export function testDeps(double, { auditRecords = [], rateLimiter = () => null, reserveReason = null } = {}) {
  const registry = {
    getProvider: (id) => (id === "ninerouter" ? double : null),
    isEnabled: () => true
  };
  return {
    registry,
    auditRecords,
    adapterFactory: () => double,
    governorFactory: async () => {
      const governor = createGovernor({ storage: createMemoryStorage({}) });
      await governor.initialize();
      await governor.configureTotals({ ninerouter: { requests: 100 } });
      if (reserveReason) {
        governor.reserve = async () => ({ ok: false, reason: reserveReason });
      }
      return governor;
    },
    rateLimiter,
    auditWriter: async (db, action, target, detail) => {
      auditRecords.push({ db, action, target, detail });
    },
    now: iso
  };
}

export const DEFAULT_BODY = {
  question: "Profile this FASTA with local statistics",
  project: PROJECT_A,
  dataset: DATASET_A
};
