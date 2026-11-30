// M7.18 owner-scoped research context tests. Offline only: metadata-driven
// fake D1, in-process Better Auth sessions, no provider or network call.
import test from "node:test";
import assert from "node:assert/strict";

import { createFetch, handlers } from "../worker.js";
import { loadResearchContext, isValidProjectId } from "../functions/api/assistant/_research-context.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { TOKEN_A, TOKEN_B, ownerOf } from "./helpers/workspace.mjs";
import { humanSession } from "./helpers/human-session.js";

const PROJECT_A = "proj_aaaaaaaaaaaaaaaa";
const PROJECT_B = "proj_bbbbbbbbbbbbbbbb";
const DATASET_A = "ds_aaaaaaaaaaaaaaaa";
const RUN_A = "run_aaaaaaaaaaaaaaaa";

async function seeded() {
  const ownerA = await ownerOf(TOKEN_A);
  const ownerB = await ownerOf(TOKEN_B);
  const { db, state } = createFakeD1AI({
    projects: [
      { public_id: PROJECT_A, name: "Moving Pictures A", owner: ownerA, settings_json: "{}",
        created_at: "2026-11-29T00:00:00.000Z", description: "Owner A study",
        scientific_objective: "Compare body sites", status: "active", updated_at: null },
      { public_id: PROJECT_B, name: "Private B study", owner: ownerB, settings_json: "{}",
        created_at: "2026-11-29T00:00:00.000Z", description: "Owner B study",
        scientific_objective: "Other objective", status: "active", updated_at: null }
    ],
    datasets: [
      { public_id: DATASET_A, project_id: PROJECT_A, filename: "reads.fastq.gz", sha256: "a".repeat(64),
        size_bytes: 128, mime: null, storage_ref: "dataset-label-only",
        fasta_text: "ACGTACGT_SUPER_SECRET_BYTES", created_at: "2026-11-29T00:00:00.000Z",
        file_format: "fastq", source: "upload", validation_state: "passed", provider_history_ref: null,
        uploaded_at: null, owner: ownerA, is_demo: 0 }
    ],
    workspace_runs: [
      { public_id: RUN_A, project_id: PROJECT_A, workflow_id: "16s-rrna-identification",
        workflow_version: "1.0.0", objective: "descriptive", input_datasets_json: JSON.stringify([DATASET_A]),
        params_json: "{}", execution_provider: "local", execution_mode: "real", state: "succeeded",
        created_at: "2026-11-29T00:00:00.000Z", completed_at: "2026-11-29T00:01:00.000Z",
        steps_json: "[]", artifact_refs_json: "[]", validation_json: "{}", provenance_json: "{}",
        error_json: "null", owner: ownerA, is_demo: 0 }
    ]
  });
  return { db, state, ownerA, ownerB };
}

function tokenRequest(path, token) {
  return new Request(`https://research.test${path}`, {
    headers: token ? { "X-Agent-Token": token } : {}
  });
}

test("project id validation is strict", () => {
  assert.equal(isValidProjectId(PROJECT_A), true);
  for (const bad of ["proj_1234", "proj_ABCDEFGHIJKLMNOP", "ds_aaaaaaaaaaaaaaaa", "proj_aaaaaaaaaaaaaaaa ", null, undefined, 12]) {
    assert.equal(isValidProjectId(bad), false, String(bad));
  }
});

test("owner A can load its own project through DTOs only", async () => {
  const { db } = await seeded();
  const env = mockAIEnv(db, TOKEN_A);
  const result = await loadResearchContext(tokenRequest("/api/assistant/context", TOKEN_A), env,
    { projectId: PROJECT_A });
  assert.equal(result.error, undefined);
  assert.equal(result.context.access, "operator_token");
  assert.equal(result.context.project.id, PROJECT_A);
  assert.equal(result.context.project.dataset_count, 1);
  assert.equal(result.context.project.run_count, 1);
  assert.deepEqual(result.context.provider, { available: false, reason: "no_enabled_llm_provider" });
  assert.equal(result.context.datasets[0].filename, "reads.fastq.gz");
  assert.equal(result.context.datasets[0].validation_state, "passed");
  assert.equal(result.context.runs[0].state, "succeeded");
  assert.ok(result.context.generated_at);
  assert.match(result.context.notice, /nothing is executed/i);
});

test("no owner digest, secrets or dataset bytes are returned", async () => {
  const { db } = await seeded();
  const result = await loadResearchContext(tokenRequest("/api/assistant/context", TOKEN_A),
    mockAIEnv(db, TOKEN_A), { projectId: PROJECT_A });
  const text = JSON.stringify(result.context);
  for (const forbidden of ["ACGTACGT_SUPER_SECRET_BYTES", TOKEN_A, "https://", "r2://"]) {
    assert.equal(text.includes(forbidden), false, `leaked ${forbidden}`);
  }
  assert.equal(text.includes(await ownerOf(TOKEN_A)), false);
  // toDatasetDto exposes only a boolean marker for FASTA presence, never bytes.
  assert.equal(result.context.datasets[0].fasta_text_present, true);
  assert.equal(Object.hasOwn(result.context.datasets[0], "fasta_text"), false);
});

test("owner B gets 404 for owner A's project, in both directions", async () => {
  const { db } = await seeded();
  const calledAsB = await loadResearchContext(tokenRequest("/api/assistant/context", TOKEN_B),
    mockAIEnv(db, TOKEN_B), { projectId: PROJECT_A });
  assert.equal(calledAsB.error?.status, 404);
  assert.equal(calledAsB.context, undefined);
  const calledAsA = await loadResearchContext(tokenRequest("/api/assistant/context", TOKEN_A),
    mockAIEnv(db, TOKEN_A), { projectId: PROJECT_B });
  assert.equal(calledAsA.error?.status, 404);
  assert.equal(calledAsA.context, undefined);
});

test("a verified human session selects human_session access and keeps owner scope", async () => {
  const { db } = await seeded();
  const env = mockAIEnv(db, TOKEN_A);
  const session = await humanSession(env, { origin: "https://m718.test", label: "m718-context" });
  // Seed the same project for the human owner so no operator token is involved.
  const humanDb = createFakeD1AI({
    projects: [{ public_id: PROJECT_A, name: "Human study", owner: session.owner,
      settings_json: "{}", created_at: "2026-11-29T00:00:00.000Z", description: "Human",
      scientific_objective: "Objective", status: "active", updated_at: null }],
    datasets: [], workspace_runs: []
  }).db;
  env.AI_DB = humanDb;
  env.__testBindHumanOwner?.(session.owner);
  const request = new Request("https://m718.test/api/assistant/context", {
    headers: { cookie: session.cookie }
  });
  const result = await loadResearchContext(request, env, { projectId: PROJECT_A });
  assert.equal(result.error, undefined);
  assert.equal(result.context.access, "human_session");
  assert.equal(result.context.project.name, "Human study");
  // The operator token cannot be promoted to a human identity.
  const withToken = new Request("https://m718.test/api/assistant/context", {
    headers: { "X-Agent-Token": TOKEN_A }
  });
  const operatorResult = await loadResearchContext(withToken, env, { projectId: PROJECT_A });
  assert.equal(operatorResult.error?.status, 404);
});

test("invalid ids and unconfigured auth fail closed", async () => {
  const { db } = await seeded();
  const missing = await loadResearchContext(tokenRequest("/api/assistant/context", TOKEN_A),
    mockAIEnv(db, TOKEN_A), { projectId: "proj_short" });
  assert.equal(missing.error?.status, 400);
  const absent = await loadResearchContext(tokenRequest("/api/assistant/context", TOKEN_A),
    mockAIEnv(db, TOKEN_A), {});
  assert.equal(absent.error?.status, 400);

  const unconfigured = new Request("https://research.test/api/assistant/context", {
    headers: { cookie: "better-auth.session_token=unconfigured" }
  });
  const denied = await loadResearchContext(unconfigured, { AI_DB: db }, { projectId: PROJECT_A });
  assert.equal(denied.error?.status, 503);
});

test("worker routing serves context and never falls through to assets", async () => {
  const { db } = await seeded();
  const env = { ...mockAIEnv(db, TOKEN_A), ASSETS: { fetch: () => { throw new Error("asset fallback used"); } } };
  const fetch = createFetch(handlers);
  const ok = await fetch(new Request(
    `https://research.test/api/assistant/context?project=${PROJECT_A}`,
    { headers: { "X-Agent-Token": TOKEN_A } }), env);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).project.id, PROJECT_A);
  const missing = await fetch(new Request("https://research.test/api/assistant/not-a-route",
    { headers: { "X-Agent-Token": TOKEN_A } }), env);
  assert.equal(missing.status, 404);
});
