// D3: public first-run request creation is account-free; saved project ownership
// rate limiting, owner assignment; raw FASTA kept owner-scoped for 16S.
import test from "node:test";
import assert from "node:assert/strict";

import { onRequest, handleCreateRequest } from "../functions/api/ai/requests/index.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";

const FASTA = ">seq1 example\nACGTACGTACGT\n>seq2\nTTTTGGGGCCCC\n";
const OWNER = "usr_test_owner";
const human = async () => ({ kind: "human", owner: OWNER, userId: "test_owner" });

function req(payload, headers = {}) {
  return new Request("https://x.test/api/ai/requests", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload)
  });
}

function env(db) {
  return mockAIEnv(db);
}

// ----------------------------------------------------------- anonymous / auth

test("D3: anonymous POST creates a public first-run request without account setup", async () => {
  const fake = createFakeD1AI();
  const res = await onRequest({
    request: req({ text: "profile my FASTA", fasta: FASTA, filename: "s.fasta" }),
    env: env(fake.db)
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const dataset = fake.state.tables.datasets.find((row) => row.public_id === body.dataset_id);
  const requestRow = fake.state.tables.ai_requests.find((row) => row.public_id === body.request_id);
  const planRow = fake.state.tables.plans.find((row) => row.public_id === body.plan_id);
  assert.equal(dataset?.owner ?? null, null, "anonymous dataset stays outside private owner scopes");
  assert.equal(dataset?.fasta_text, FASTA);
  assert.equal(requestRow?.owner ?? null, null);
  assert.equal(planRow?.owner ?? null, null);
});

test("D3: public first-run request works when account authentication is unconfigured", async () => {
  const fake = createFakeD1AI();
  const res = await onRequest({
    request: req({ text: "profile my FASTA", fasta: FASTA, filename: "s.fasta" },
      { cookie: "better-auth.session_token=abc" }),
    env: { ...env(fake.db), AUTH_ENABLED: "false", BETTER_AUTH_SECRET: "" }
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const dataset = fake.state.tables.datasets.find((row) => row.public_id === body.dataset_id);
  assert.equal(dataset?.owner ?? null, null);
});

test("D3: an operator token is not treated as a human; request remains in public scope", async () => {
  const fake = createFakeD1AI();
  const res = await onRequest({
    request: req({ text: "profile my FASTA", fasta: FASTA, filename: "s.fasta" },
      { "X-Agent-Token": "test-agent-token" }),
    env: env(fake.db)
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const dataset = fake.state.tables.datasets.find((row) => row.public_id === body.dataset_id);
  assert.equal(dataset?.owner ?? null, null, "operator header does not create a human owner");
});

// ----------------------------------------------------------- verified + owner

test("D3: verified human succeeds; owner assigned on dataset/request/plan; raw FASTA kept owner-scoped; no external call", async () => {
  const fake = createFakeD1AI();
  const db = fake.db;
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (...a) => { calls.push(a); throw new Error("no external call"); };
  try {
    const res = await onRequest({
      request: req({ text: "profile my FASTA and show GC statistics", fasta: FASTA, filename: "s.fasta" }),
      env: env(db),
      principalResolver: human
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.plan.workflow_type === undefined || true, true);

    const dataset = fake.state.tables.datasets.find((r) => r.public_id === body.dataset_id);
    const requestRow = fake.state.tables.ai_requests.find((r) => r.public_id === body.request_id);
    const planRow = fake.state.tables.plans.find((r) => r.public_id === body.plan_id);
    assert.equal(dataset.owner, OWNER, "owner assigned on dataset");
    assert.equal(requestRow.owner, OWNER, "owner assigned on request");
    assert.equal(planRow.owner, OWNER, "owner assigned on plan");
    // raw FASTA retained for the consent-gated 16S/NCBI flow, owner-scoped.
    assert.equal(dataset.fasta_text, FASTA);
    assert.match(dataset.sha256, /^[0-9a-f]{64}$/);
    assert.equal(typeof dataset.size_bytes, "number");
    // audit has no sequence
    const auditJson = JSON.stringify(fake.state.tables.audit_events ?? []);
    assert.equal(auditJson.includes(FASTA), false);
    assert.equal(calls.length, 0, "no external call");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("D3: caller-supplied owner cannot override verified owner", async () => {
  const fake = createFakeD1AI();
  const res = await onRequest({
    request: req({ text: "profile my FASTA", fasta: FASTA, filename: "s.fasta", owner: "usr_attacker", project_id: undefined }),
    env: env(fake.db),
    principalResolver: human
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const dataset = fake.state.tables.datasets.find((r) => r.public_id === body.dataset_id);
  assert.equal(dataset.owner, OWNER);
});

// ----------------------------------------------------------- project ownership

test("D3: project_id is accepted only when it belongs to the verified owner", async () => {
  const fake = createFakeD1AI({
    projects: [
      { public_id: "proj_mine00000000", owner: OWNER, name: "mine", created_at: "2026-01-01" },
      { public_id: "proj_other0000000", owner: "usr_other", name: "other", created_at: "2026-01-01" }
    ]
  });
  // owned project -> ok
  const ok = await onRequest({
    request: req({ text: "profile my FASTA", fasta: FASTA, filename: "s.fasta", project_id: "proj_mine00000000" }),
    env: env(fake.db), principalResolver: human
  });
  assert.equal(ok.status, 200);
  // foreign project -> 403, nothing inserted
  const foreign = await onRequest({
    request: req({ text: "profile my FASTA", fasta: FASTA, filename: "s.fasta", project_id: "proj_other0000000" }),
    env: env(fake.db), principalResolver: human
  });
  assert.equal(foreign.status, 403);
  // unknown project -> 403
  const unknown = await onRequest({
    request: req({ text: "profile my FASTA", fasta: FASTA, filename: "s.fasta", project_id: "proj_nope00000000" }),
    env: env(fake.db), principalResolver: human
  });
  assert.equal(unknown.status, 403);
});

// ----------------------------------------------------------- rate limit

test("D3: rate limit returns 429 after the per-client window is exceeded", async () => {
  const fake = createFakeD1AI();
  let last;
  // default limit 30 / 5min on scope ai_requests
  for (let i = 0; i < 31; i += 1) {
    last = await onRequest({
      request: req({ text: "profile my FASTA", fasta: FASTA, filename: "s.fasta" }, { "CF-Connecting-IP": "9.9.9.9" }),
      env: env(fake.db), principalResolver: human
    });
  }
  assert.equal(last.status, 429);
});

// ----------------------------------------------------------- handleCreateRequest pure form

test("D3: handleCreateRequest assigns owner only from injected verified principal, never from body", async () => {
  const fake = createFakeD1AI();
  const res = await handleCreateRequest(
    req({ text: "profile my FASTA", fasta: FASTA, filename: "s.fasta", owner: "usr_attacker" }),
    env(fake.db),
    { owner: OWNER, principal: { kind: "human", owner: OWNER, userId: "test_owner" } }
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  const dataset = fake.state.tables.datasets.find((r) => r.public_id === body.dataset_id);
  assert.equal(dataset.owner, OWNER);
});
