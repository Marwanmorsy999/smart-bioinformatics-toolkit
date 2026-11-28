// M7.15 authorization regression tests. Offline only: in-memory SQLite via
// node:sqlite, Better Auth signs real sessions in-process, no provider call,
// no R2, no production/staging D1. Every request goes through the real Worker
// router (createFetch) so the checks are independently testable.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createFetch, handlers } from "../worker.js";
import { createAuth } from "../functions/api/auth/config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://m7-15-authz.test";
const workerFetch = createFetch(handlers);

function makeDb() {
  const raw = new DatabaseSync(":memory:");
  for (const file of readdirSync(path.join(ROOT, "migrations")).sort()) {
    raw.exec(readFileSync(path.join(ROOT, "migrations", file), "utf8"));
  }
  // D1-shaped facade: the handlers use prepare().bind().all()/run().
  return {
    prepare(sql) {
      const stmt = raw.prepare(sql);
      let values = [];
      return {
        bind(...bound) { values = bound; return this; },
        async all() { return { success: true, results: stmt.all(...values) }; },
        async run() {
          const info = stmt.run(...values);
          return { success: true, meta: { changes: Number(info.changes ?? 0) } };
        },
        async first() { return stmt.get(...values) ?? null; }
      };
    },
    // Used only by the test's own seeds (not by Better Auth).
    raw
  };
}

function makeEnv(db, secret) {
  return {
    BLAST_DB: db.raw, // Better Auth's D1/SQLite adapter
    AI_DB: db,        // handlers' D1-shaped facade
    BETTER_AUTH_SECRET: secret,
    AUTH_ENABLED: "true",
    AI_AGENT_TOKEN: "m7-15-operator-token",
    AI_EXECUTION_MODE: "mock",
    GALAXY_ENABLED: "true",
    GALAXY_BASE_URL: "https://m7-15-galaxy.invalid",
    GALAXY_API_KEY: "MOCK-KEY-NOT-A-REAL-SECRET",
    // In-process MOCK discovery only. Every test below must be denied before
    // any submission (POST), so a POST is a hard failure.
    FETCH_IMPL: async (input, init = {}) => {
      const url = String(input);
      const method = init.method ?? "GET";
      if (method === "POST") throw new Error("no provider submission is allowed in authz tests");
      if (url.includes("/api/tools")) {
        return new Response(JSON.stringify([{ id: "mock.tool", name: "Mock tool", inputs: [], outputs: [] }]), {
          status: 200, headers: { "Content-Type": "application/json" }
        });
      }
      if (url.includes("/api/workflows")) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`unexpected provider GET in authz tests: ${url}`);
    }
  };
}

async function signUp(env, label) {
  const auth = createAuth(env, { baseURL: BASE });
  const email = `${label}-${randomBytes(4).toString("hex")}@example.invalid`;
  const response = await auth.handler(new Request(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ name: label, email, password: `Pw!${randomBytes(12).toString("hex")}` })
  }));
  assert.equal(response.status, 200, await response.text());
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
  assert.ok(session?.user?.id, "fixture must produce a verified user id");
  return { cookie, userId: String(session.user.id), owner: `usr_${session.user.id}` };
}

function seedDataset(db, publicId, owner) {
  db.raw.prepare(`INSERT INTO datasets (public_id, project_id, filename, sha256, size_bytes, owner, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(publicId, null, "sample.fasta", "a".repeat(64), 8, owner, new Date().toISOString());
}

function seedConsent(db, overrides = {}) {
  const row = {
    id: "pcon_1111111111111111", dataset_id: "ds_1111111111111111", provider: "galaxy",
    destination: "galaxy", operation: "submit_job", owner: "", sha: "a".repeat(64),
    ...overrides
  };
  db.raw.prepare(`INSERT INTO provider_consents
    (public_id, dataset_id, provider, destination, scope_json, granted, created_at, expires_at,
     owner, dataset_sha256, operation, transfer_scope)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.dataset_id, row.provider, row.destination,
      JSON.stringify({ operation: row.operation, destination: row.destination }),
      1, new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + 60000).toISOString(),
      row.owner, row.sha, row.operation, JSON.stringify({ provider: row.provider, destination: row.destination }));
  return row.id;
}

function request(method, path, body, headers = {}) {
  const init = {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers }
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`${BASE}${path}`, init);
}

async function call(env, method, path, body, headers) {
  return workerFetch(request(method, path, body, headers), env, {});
}

function authHeaders(session) {
  return { cookie: session.cookie };
}

// ---------------------------------------------------------------------------

test("anonymous provider and artifact-upload requests are rejected before egress", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  seedDataset(db, "ds_1111111111111111", "usr_any");
  for (const [method, path, body] of [
    ["POST", "/api/providers/chat", { provider: "ninerouter", message: "hello" }],
    ["POST", "/api/providers/plan", { objective: "plan" }],
    ["POST", "/api/providers/consent", { provider: "galaxy", dataset_id: "ds_1111111111111111", granted: true }],
    ["POST", "/api/providers/jobs", { provider: "galaxy", tool_id: "mock.tool", dataset_id: "ds_1111111111111111", consent_id: "pcon_1111111111111111" }],
    ["POST", "/api/artifacts/upload-url", { dataset_id: "ds_1111111111111111", filename: "s.fasta", size_bytes: 4, sha256: "a".repeat(64) }]
  ]) {
    const response = await call(env, method, path, body);
    assert.equal(response.status, 401, `${path} must reject anonymous callers`);
  }
});

test("a verified session cannot use another user's dataset or run", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const alice = await signUp(env, "alice");
  const bob = await signUp(env, "bob");
  seedDataset(db, "ds_1111111111111111", alice.owner);
  db.raw.prepare(`INSERT INTO projects (public_id, name, owner, created_at) VALUES (?, ?, ?, ?)`)
    .run("proj_1111111111111111", "Alice project", alice.owner, new Date().toISOString());
  db.raw.prepare(`INSERT INTO workspace_runs (public_id, project_id, workflow_id, workflow_version,
    input_datasets_json, params_json, state, created_at, owner) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run("run_1111111111111111", "proj_1111111111111111", "wf", "1", "[]", "{}", "planned", new Date().toISOString(), alice.owner);

  const upload = await call(env, "POST", "/api/artifacts/upload-url", {
    dataset_id: "ds_1111111111111111", filename: "s.fasta", size_bytes: 4, sha256: "a".repeat(64)
  }, authHeaders(bob));
  assert.equal(upload.status, 403, "cross-user upload ticket must be denied");

  const project = await call(env, "GET", "/api/workspace/projects/proj_1111111111111111", undefined, authHeaders(bob));
  assert.notEqual(project.status, 200, "cross-user project must be denied");

  const run = await call(env, "GET", "/api/workspace/runs/run_1111111111111111", undefined, authHeaders(bob));
  assert.notEqual(run.status, 200, "cross-user run must be denied");
});

test("consent cannot be transferred between users", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const alice = await signUp(env, "alice");
  const bob = await signUp(env, "bob");
  seedDataset(db, "ds_1111111111111111", bob.owner); // Bob owns the dataset
  seedConsent(db, { owner: alice.owner, dataset_id: "ds_1111111111111111" }); // Alice's consent

  const response = await call(env, "POST", "/api/providers/jobs", {
    provider: "galaxy", tool_id: "mock.tool", dataset_id: "ds_1111111111111111",
    consent_id: "pcon_1111111111111111", size_bytes: 0
  }, authHeaders(bob));
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("X-Governor-Reason"), "consent_mismatch");
});

test("consent cannot authorize a different provider, operation or dataset", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const alice = await signUp(env, "alice");
  seedDataset(db, "ds_1111111111111111", alice.owner);
  seedDataset(db, "ds_2222222222222222", alice.owner);

  // Wrong provider on the consent row.
  seedConsent(db, { id: "pcon_1111111111111111", owner: alice.owner, provider: "smartsbio", destination: "smartsbio" });
  const wrongProvider = await call(env, "POST", "/api/providers/jobs", {
    provider: "galaxy", tool_id: "mock.tool", dataset_id: "ds_1111111111111111",
    consent_id: "pcon_1111111111111111", size_bytes: 0
  }, authHeaders(alice));
  assert.equal(wrongProvider.status, 403);
  assert.equal(wrongProvider.headers.get("X-Governor-Reason"), "consent_mismatch");

  // Wrong operation.
  seedConsent(db, { id: "pcon_2222222222222222", owner: alice.owner, operation: "invoke_workflow" });
  const wrongOperation = await call(env, "POST", "/api/providers/jobs", {
    provider: "galaxy", tool_id: "mock.tool", dataset_id: "ds_1111111111111111",
    consent_id: "pcon_2222222222222222", size_bytes: 0
  }, authHeaders(alice));
  assert.equal(wrongOperation.status, 403);
  assert.equal(wrongOperation.headers.get("X-Governor-Reason"), "consent_scope_operation");

  // Wrong dataset.
  seedConsent(db, { id: "pcon_3333333333333333", owner: alice.owner, dataset_id: "ds_1111111111111111" });
  const wrongDataset = await call(env, "POST", "/api/providers/jobs", {
    provider: "galaxy", tool_id: "mock.tool", dataset_id: "ds_2222222222222222",
    consent_id: "pcon_3333333333333333", size_bytes: 0
  }, authHeaders(alice));
  assert.equal(wrongDataset.status, 403);
});

test("missing datasets and cross-owner uploads never receive an upload ticket", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const alice = await signUp(env, "alice");
  const bob = await signUp(env, "bob");
  seedDataset(db, "ds_1111111111111111", alice.owner);

  const missing = await call(env, "POST", "/api/artifacts/upload-url", {
    dataset_id: "ds_ffffffffffffffff", filename: "s.fasta", size_bytes: 4, sha256: "a".repeat(64)
  }, authHeaders(bob));
  assert.equal(missing.status, 404, "missing dataset must not yield a ticket");

  const crossOwner = await call(env, "POST", "/api/artifacts/upload-url", {
    dataset_id: "ds_1111111111111111", filename: "s.fasta", size_bytes: 4, sha256: "a".repeat(64)
  }, authHeaders(bob));
  assert.equal(crossOwner.status, 403);
});

test("legacy Galaxy upload rejects anonymous and cross-user callers with a valid consent id", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const alice = await signUp(env, "alice");
  const bob = await signUp(env, "bob");
  seedDataset(db, "ds_1111111111111111", alice.owner);
  seedConsent(db, { owner: alice.owner, dataset_id: "ds_1111111111111111" });
  const uploadHeaders = {
    "X-Dataset-Id": "ds_1111111111111111",
    "X-Consent-Id": "pcon_1111111111111111",
    "X-Filename": "sample.fasta",
    "X-Input-Hash": "a".repeat(64),
    "X-Size-Bytes": "8"
  };

  const anonymous = await workerFetch(new Request(`${BASE}/api/providers/galaxy/upload`, {
    method: "POST", headers: uploadHeaders, body: "ACGTACGT"
  }), env, {});
  assert.equal(anonymous.status, 401, "anonymous Galaxy upload must be rejected");

  const crossUser = await workerFetch(new Request(`${BASE}/api/providers/galaxy/upload`, {
    method: "POST", headers: { ...uploadHeaders, cookie: bob.cookie }, body: "ACGTACGT"
  }), env, {});
  assert.notEqual(crossUser.status, 201, "cross-user Galaxy upload must not transmit bytes");
});

test("per-owner upload quota is bounded", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  env.MAX_OWNER_UPLOADS = 0;
  const alice = await signUp(env, "alice");
  seedDataset(db, "ds_1111111111111111", alice.owner);
  const response = await call(env, "POST", "/api/artifacts/upload-url", {
    dataset_id: "ds_1111111111111111", filename: "s.fasta", size_bytes: 4, sha256: "a".repeat(64)
  }, authHeaders(alice));
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("X-Quota"), "MAX_OWNER_UPLOADS");
});

test("legacy Galaxy upload rejects a caller-supplied project id not bound to the owned dataset", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const alice = await signUp(env, "alice");
  const bob = await signUp(env, "bob");
  const datasetId = "ds_4444444444444444";
  const aliceProjectId = "proj_4444444444444444";
  const bobProjectId = "proj_5555555555555555";

  db.raw.prepare(`INSERT INTO projects (public_id, name, owner, created_at) VALUES (?, ?, ?, ?)`)
    .run(aliceProjectId, "Alice project", alice.owner, new Date().toISOString());
  db.raw.prepare(`INSERT INTO projects (public_id, name, owner, created_at) VALUES (?, ?, ?, ?)`)
    .run(bobProjectId, "Bob project", bob.owner, new Date().toISOString());
  seedDataset(db, datasetId, alice.owner);
  db.raw.prepare("UPDATE datasets SET project_id = ? WHERE public_id = ?")
    .run(aliceProjectId, datasetId);
  const consentId = seedConsent(db, {
    id: "pcon_4444444444444444",
    owner: alice.owner,
    dataset_id: datasetId
  });

  const response = await workerFetch(new Request(`${BASE}/api/providers/galaxy/upload`, {
    method: "POST",
    headers: {
      "X-Dataset-Id": datasetId,
      "X-Consent-Id": consentId,
      "X-Filename": "sample.fasta",
      "X-Input-Hash": "a".repeat(64),
      "X-Size-Bytes": "8",
      "X-Project-Id": bobProjectId,
      cookie: alice.cookie
    },
    body: "ACGTACGT"
  }), env, {});

  assert.equal(response.status, 403, "caller-selected project must not override the dataset's registered project");
  assert.equal(response.headers.get("X-Error-Detail")?.includes("project_mismatch"), true);
  const consent = db.raw.prepare("SELECT used_at FROM provider_consents WHERE public_id = ?").get(consentId);
  assert.equal(consent.used_at, null, "mismatched project must be rejected before consuming consent");
});

test("operator token cannot substitute for a human session on consent or external provider egress", async () => {
  const db = makeDb();
  const env = makeEnv(db, randomBytes(32).toString("hex"));
  const operatorHeaders = { "X-Agent-Token": "m7-15-operator-token" };
  const requests = [
    ["POST", "/api/providers/chat", { provider: "ninerouter", message: "hello" }],
    ["POST", "/api/providers/plan", { objective: "plan" }],
    ["POST", "/api/providers/consent", { provider: "galaxy", dataset_id: "ds_1111111111111111", granted: true }],
    ["POST", "/api/providers/jobs", { provider: "galaxy", tool_id: "mock.tool", dataset_id: "ds_1111111111111111", consent_id: "pcon_1111111111111111" }]
  ];
  for (const [method, path, body] of requests) {
    const response = await call(env, method, path, body, operatorHeaders);
    assert.equal(response.status, 401, `${path} must require a human session, not the operator token`);
  }

  const galaxyUpload = await workerFetch(new Request(`${BASE}/api/providers/galaxy/upload`, {
    method: "POST",
    headers: {
      ...operatorHeaders,
      "X-Dataset-Id": "ds_1111111111111111",
      "X-Consent-Id": "pcon_1111111111111111",
      "X-Filename": "sample.fasta",
      "X-Input-Hash": "a".repeat(64),
      "X-Size-Bytes": "8"
    },
    body: "ACGTACGT"
  }), env, {});
  assert.equal(galaxyUpload.status, 401, "Galaxy upload must require a human session");
});
