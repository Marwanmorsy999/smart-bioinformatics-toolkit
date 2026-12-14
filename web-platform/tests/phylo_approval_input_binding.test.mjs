// OFFLINE policy-boundary regression for phylogenetics approval/consent.
// Uses an in-memory Better Auth human session + fake D1. No Galaxy adapter,
// provider fetch, history, dataset upload or scientific job is performed.
import test from "node:test";
import assert from "node:assert/strict";

import { onRequest } from "../functions/api/ai/workflows/phylo/run.js";
import { hashInput } from "../functions/api/blast/_lib.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { humanSession } from "./helpers/human-session.js";

const PROJECT_ID = "proj_1234567890abcdef";
const DATASET_ID = "ds_1234567890abcdef";
const REGISTERED_FASTA = ">taxon_a\nACGTACGTACG\n>taxon_b\nACGTACGTTCG\n>taxon_c\nACGTTCGTACG\n";
const CHANGED_FASTA = ">taxon_a\nACGTACGTACG\n>taxon_b_revised\nACGTACGTTCG\n>taxon_c\nACGTTCGTACG\n";

let requestSequence = 0;

async function setup({ registeredFasta = REGISTERED_FASTA } = {}) {
  const env = {
    ...mockAIEnv(null),
    GALAXY_ENABLED: "true",
    GALAXY_BASE_URL: "https://galaxy.example.invalid",
    GALAXY_API_KEY: "offline-test-secret"
  };
  const session = await humanSession(env, { label: "phylo-input-binding" });
  const { db, state } = createFakeD1AI({
    projects: [{
      public_id: PROJECT_ID,
      owner: session.owner,
      name: "Offline phylo approval test",
      status: "active",
      created_at: "2026-12-14T00:00:00.000Z"
    }],
    datasets: [{
      public_id: DATASET_ID,
      owner: session.owner,
      project_id: PROJECT_ID,
      filename: "registered.fasta",
      file_format: "fasta",
      sha256: await hashInput(registeredFasta),
      size_bytes: new TextEncoder().encode(registeredFasta).byteLength,
      validation_state: "validated",
      fasta_text: null,
      created_at: "2026-12-14T00:00:00.000Z",
      is_demo: 0
    }]
  });
  env.AI_DB = db;
  return { env, session, db, state };
}

async function runGate(fixture, payload) {
  let governorFactoryCalls = 0;
  const networkCalls = [];
  const request = new Request("https://app.example.test/api/ai/workflows/phylo/run", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: fixture.session.cookie,
      "CF-Connecting-IP": `198.51.100.${++requestSequence}`
    },
    body: JSON.stringify(payload)
  });
  const response = await onRequest({
    request,
    env: fixture.env,
    params: {},
    deps: {
      governorFactory: async () => {
        governorFactoryCalls += 1;
        // Reaching the governor is an expected endpoint for the positive case;
        // throw before any reservation or execution so the test remains offline.
        throw new Error("OFFLINE_TEST_STOP_BEFORE_RESERVATION");
      }
    },
    fetchImpl: async (...args) => {
      networkCalls.push(args);
      throw new Error("GALAXY_NETWORK_FORBIDDEN_IN_TEST");
    }
  });
  return {
    response,
    body: await response.json(),
    governorFactoryCalls,
    networkCalls
  };
}

test("dataset-bound consent is rejected when inline FASTA differs from the registered dataset hash", async () => {
  const fixture = await setup();
  const submittedHash = await hashInput(CHANGED_FASTA);
  const result = await runGate(fixture, {
    approved: true,
    consent_granted: true,
    dataset_id: DATASET_ID,
    fasta_text: CHANGED_FASTA,
    reviewed_input_sha256: submittedHash
  });

  assert.equal(result.response.status, 403);
  assert.equal(result.body.code, "dataset_content_mismatch");
  assert.equal(result.governorFactoryCalls, 0,
    "a dataset/sequence mismatch must be denied before budget initialization or reservation");
  assert.equal(result.networkCalls.length, 0,
    "a mismatched dataset must never construct an adapter or access Galaxy");
  assert.equal((fixture.state.tables.jobs ?? []).length, 0);
  assert.equal((fixture.state.tables.workspace_runs ?? []).length, 0);
});

test("inline submission is rejected when the reviewed FASTA fingerprint is stale or missing", async () => {
  const fixture = await setup();
  const staleHash = await hashInput(CHANGED_FASTA);
  const result = await runGate(fixture, {
    approved: true,
    consent_granted: true,
    fasta_text: REGISTERED_FASTA,
    reviewed_input_sha256: staleHash
  });

  assert.equal(result.response.status, 409);
  assert.equal(result.body.code, "approval_input_mismatch");
  assert.equal(result.governorFactoryCalls, 0);
  assert.equal(result.networkCalls.length, 0);
});

test("matching registered data and reviewed hash pass the content gate but still stop before Galaxy", async () => {
  const fixture = await setup();
  const matchingHash = await hashInput(REGISTERED_FASTA);
  const result = await runGate(fixture, {
    approved: true,
    consent_granted: true,
    dataset_id: DATASET_ID,
    fasta_text: REGISTERED_FASTA,
    reviewed_input_sha256: matchingHash
  });

  assert.equal(result.response.status, 503);
  assert.equal(result.body.code, "governor_unavailable");
  assert.equal(result.governorFactoryCalls, 1,
    "the matching owner-verified input should proceed to the next gate");
  assert.equal(result.networkCalls.length, 0,
    "the test governor stops execution before any Galaxy adapter/network call");
});
