import test from "node:test";
import assert from "node:assert/strict";
import { handleCreateDataset, handleCreateDatasetBundle, handleListDatasets } from "../functions/api/workspace/projects/[id]/datasets.js";
import { makeRequest, TOKEN_A, TOKEN_B, ownerOf, newWorkspaceEnv, SHA256_A, SHA256_B } from "./helpers/workspace.mjs";

const PROJECT_A = "proj_1111111111111111";
const PROJECT_B = "proj_2222222222222222";

function seed(ownerA, ownerB) {
  return {
    projects: [
      { public_id: PROJECT_A, name: "Mine", owner: ownerA, status: "active", created_at: "2026-11-26T00:00:00.000Z" },
      { public_id: PROJECT_B, name: "Theirs", owner: ownerB, status: "active", created_at: "2026-11-26T00:00:00.000Z" }
    ]
  };
}

function validPayload(extra = {}) {
  return {
    filename: "isolates.fasta",
    sha256: SHA256_A,
    size_bytes: 4096,
    file_format: "fasta",
    source: "field-survey",
    validation_state: "passed",
    ...extra
  };
}

function idsFactory() {
  let counter = 0;
  return (prefix) => `${prefix}_${(++counter).toString(16).padStart(16, "0")}`;
}

test("dataset registration stores metadata only and no FASTA bytes", async () => {
  const owner = await ownerOf(TOKEN_A);
  const { env, state } = newWorkspaceEnv(seed(owner, await ownerOf(TOKEN_B)));
  const response = await handleCreateDataset(makeRequest("POST", `/api/workspace/projects/${PROJECT_A}/datasets`, TOKEN_A, validPayload()), env, PROJECT_A, { idFactory: idsFactory() });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.bytes_uploaded, false);
  assert.equal(body.storage_policy, "metadata-only");
  assert.equal(body.dataset.storage_ref, "metadata-only://none");
  assert.equal(body.dataset.fasta_text_present, false);
  assert.equal(Object.hasOwn(body.dataset, "fasta_text"), false);
  assert.equal(Object.hasOwn(body.dataset, "fasta_text_present"), true);
  const stored = state.tables.datasets[0];
  assert.equal(stored.fasta_text, null);
  assert.equal(stored.owner, owner);
  assert.equal(stored.sha256, SHA256_A);
  assert.equal(stored.file_format, "fasta");
  assert.equal(stored.validation_state, "passed");
  assert.equal(stored.is_demo, 0);
  assert.equal(state.tables.audit_events[0].detail_json.includes("bytes_uploaded\":false"), true);
});

test("provider history reference is stored as a reference with a metadata-only marker", async () => {
  const owner = await ownerOf(TOKEN_A);
  const { env, state } = newWorkspaceEnv(seed(owner, await ownerOf(TOKEN_B)));
  const response = await handleCreateDataset(
    makeRequest("POST", `/api/workspace/projects/${PROJECT_A}/datasets`, TOKEN_A, validPayload({ provider_history_ref: "history-abc-123" })),
    env, PROJECT_A, { idFactory: idsFactory() }
  );
  assert.equal(response.status, 201);
  assert.equal((await response.json()).dataset.storage_ref, "metadata-only://provider-history");
  assert.equal(state.tables.datasets[0].provider_history_ref, "history-abc-123");
  assert.equal(state.tables.datasets[0].fasta_text, null);
});

test("public URL fields and http history references are rejected", async () => {
  const owner = await ownerOf(TOKEN_A);
  const { env } = newWorkspaceEnv(seed(owner, await ownerOf(TOKEN_B)));
  for (const extra of [
    { url: "https://example.test/public" },
    { download_url: "https://example.test/file" },
    { public_url: "https://example.test/file" },
    { artifact_url: "https://example.test/file" },
    { provider_history_ref: "https://example.test/history" }
  ]) {
    const response = await handleCreateDataset(
      makeRequest("POST", `/api/workspace/projects/${PROJECT_A}/datasets`, TOKEN_A, validPayload(extra)),
      env, PROJECT_A, { idFactory: idsFactory() }
    );
    assert.equal(response.status, 400, JSON.stringify(extra));
  }
});

test("dataset registration validates filename, hash, size and validation state", async () => {
  const owner = await ownerOf(TOKEN_A);
  const { env } = newWorkspaceEnv(seed(owner, await ownerOf(TOKEN_B)));
  const invalid = [
    { ...validPayload(), filename: "" },
    { ...validPayload(), filename: "../escape.fasta" },
    { ...validPayload(), sha256: "not-hex" },
    { ...validPayload(), sha256: SHA256_B.toUpperCase() },
    { ...validPayload(), size_bytes: -1 },
    { ...validPayload(), size_bytes: 1.5 },
    { ...validPayload(), validation_state: "unknown" }
  ];
  for (const payload of invalid) {
    const response = await handleCreateDataset(
      makeRequest("POST", `/api/workspace/projects/${PROJECT_A}/datasets`, TOKEN_A, payload),
      env, PROJECT_A, { idFactory: idsFactory() }
    );
    assert.equal(response.status, 400, JSON.stringify(payload).slice(0, 80));
  }
});

test("dataset parent project must be owned by the caller", async () => {
  const ownerA = await ownerOf(TOKEN_A);
  const ownerB = await ownerOf(TOKEN_B);
  const { env, state } = newWorkspaceEnv(seed(ownerA, ownerB));
  const response = await handleCreateDataset(
    makeRequest("POST", `/api/workspace/projects/${PROJECT_B}/datasets`, TOKEN_A, validPayload()),
    env, PROJECT_B, { idFactory: idsFactory() }
  );
  assert.equal(response.status, 404);
  assert.equal((state.tables.datasets ?? []).length, 0);
});

test("dataset registration requires the operator token", async () => {
  const owner = await ownerOf(TOKEN_A);
  const { env } = newWorkspaceEnv(seed(owner, await ownerOf(TOKEN_B)));
  const response = await handleCreateDataset(
    makeRequest("POST", `/api/workspace/projects/${PROJECT_A}/datasets`, null, validPayload()),
    env, PROJECT_A, { idFactory: idsFactory() }
  );
  assert.equal(response.status, 401);
});

test("dataset list is scoped to project and owner", async () => {
  const ownerA = await ownerOf(TOKEN_A);
  const ownerB = await ownerOf(TOKEN_B);
  const { env } = newWorkspaceEnv({
    ...seed(ownerA, ownerB),
    datasets: [
      { public_id: "ds_aaaaaaaaaaaaaaaa", project_id: PROJECT_A, owner: ownerA, filename: "mine.fasta", sha256: SHA256_A, created_at: "2026-11-26T00:00:01.000Z" },
      { public_id: "ds_bbbbbbbbbbbbbbbb", project_id: PROJECT_A, owner: ownerB, filename: "foreign.fasta", sha256: SHA256_B, created_at: "2026-11-26T00:00:02.000Z" },
      { public_id: "ds_cccccccccccccccc", project_id: PROJECT_B, owner: ownerA, filename: "other-project.fasta", sha256: SHA256_A, created_at: "2026-11-26T00:00:03.000Z" }
    ]
  });
  const response = await handleListDatasets(makeRequest("GET", `/api/workspace/projects/${PROJECT_A}/datasets`), env, PROJECT_A);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.count, 1);
  assert.equal(body.datasets[0].filename, "mine.fasta");
  assert.ok(!JSON.stringify(body).includes("foreign.fasta"));
  assert.ok(!JSON.stringify(body).includes("other-project.fasta"));
});

test("dataset list rejects cross-owner parent access", async () => {
  const ownerA = await ownerOf(TOKEN_A);
  const ownerB = await ownerOf(TOKEN_B);
  const { env } = newWorkspaceEnv(seed(ownerA, ownerB));
  const response = await handleListDatasets(makeRequest("GET", `/api/workspace/projects/${PROJECT_B}/datasets`), env, PROJECT_B);
  assert.equal(response.status, 404);
});

test("dataset list rejects malformed project ids", async () => {
  const { env } = newWorkspaceEnv();
  const response = await handleListDatasets(makeRequest("GET", "/api/workspace/projects/not-an-id/datasets"), env, "not-an-id");
  assert.equal(response.status, 400);
});


function validMicrobiomeBundle() {
  return {
    datasets: [
      { role: "reads", filename: "reads.fastq", sha256: SHA256_A, size_bytes: 88,
        file_format: "fastq", source: "ignored-client-source", validation_state: "passed" },
      { role: "barcodes", filename: "barcodes.fastq", sha256: SHA256_B, size_bytes: 64,
        file_format: "fastq", source: "ignored-client-source", validation_state: "passed" },
      { role: "metadata", filename: "samples.tsv", sha256: "c".repeat(64), size_bytes: 42,
        file_format: "tsv", source: "ignored-client-source", validation_state: "passed" }
    ]
  };
}

test("microbiome bundle registers all three metadata records atomically and retries idempotently", async () => {
  const owner = await ownerOf(TOKEN_A);
  const { env, state, db } = newWorkspaceEnv(seed(owner, await ownerOf(TOKEN_B)));
  const payload = validMicrobiomeBundle();
  const first = await handleCreateDatasetBundle(
    makeRequest("POST", "/api/workspace/projects/" + PROJECT_A + "/datasets", TOKEN_A, payload),
    env, PROJECT_A, { idFactory: idsFactory(), now: Date.parse("2026-12-18T00:00:00.000Z") }
  );
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  assert.deepEqual(firstBody.datasets.map((item) => item.role), ["reads", "barcodes", "metadata"]);
  assert.equal(firstBody.count, 3);
  assert.equal(firstBody.created_count, 3);
  assert.equal(firstBody.reused_count, 0);
  assert.equal(firstBody.bytes_uploaded, false);
  assert.equal(firstBody.storage_policy, "metadata-only");
  assert.equal(state.tables.datasets.length, 3);
  assert.equal(state.tables.audit_events.length, 3);
  assert.equal(db.state.batchCalls, 1);

  for (const entry of firstBody.datasets) {
    assert.equal(entry.dataset.storage_ref, "metadata-only://none");
    assert.equal(entry.dataset.fasta_text_present, false);
    assert.equal(Object.hasOwn(entry.dataset, "fasta_text"), false);
    const stored = state.tables.datasets.find((row) => row.public_id === entry.dataset.id);
    assert.ok(stored);
    assert.equal(stored.owner, owner);
    assert.equal(stored.project_id, PROJECT_A);
    assert.equal(stored.fasta_text, null);
    assert.equal(stored.validation_state, "unvalidated");
    assert.equal(stored.source, "workbench-microbiome-bundle:" + entry.role);
  }

  const second = await handleCreateDatasetBundle(
    makeRequest("POST", "/api/workspace/projects/" + PROJECT_A + "/datasets", TOKEN_A, payload),
    env, PROJECT_A, { idFactory: idsFactory(), now: Date.parse("2026-12-18T00:01:00.000Z") }
  );
  assert.equal(second.status, 201);
  const secondBody = await second.json();
  assert.equal(secondBody.created_count, 0);
  assert.equal(secondBody.reused_count, 3);
  assert.deepEqual(secondBody.datasets.map((item) => item.dataset.id),
    firstBody.datasets.map((item) => item.dataset.id));
  assert.ok(secondBody.datasets.every((item) => item.reused === true));
  assert.equal(state.tables.datasets.length, 3);
  assert.equal(state.tables.audit_events.length, 3);
  assert.equal(db.state.batchCalls, 1);
});

test("microbiome bundle validation rejects missing roles, bad formats and file bytes before any write", async () => {
  const owner = await ownerOf(TOKEN_A);
  const { env, state } = newWorkspaceEnv(seed(owner, await ownerOf(TOKEN_B)));
  const valid = validMicrobiomeBundle();
  const invalidPayloads = [
    { datasets: valid.datasets.slice(0, 2) },
    { datasets: [valid.datasets[0], { ...valid.datasets[0], role: "barcodes" }, valid.datasets[2]] },
    { datasets: valid.datasets.map((item) => item.role === "metadata" ? { ...item, file_format: "fastq" } : item) },
    { datasets: valid.datasets.map((item) => item.role === "reads" ? { ...item, fasta: ">x\\nACGT" } : item) },
    { ...valid, unexpected: true }
  ];
  for (const payload of invalidPayloads) {
    const response = await handleCreateDatasetBundle(
      makeRequest("POST", "/api/workspace/projects/" + PROJECT_A + "/datasets", TOKEN_A, payload),
      env, PROJECT_A, { idFactory: idsFactory() }
    );
    assert.equal(response.status, 400, JSON.stringify(payload).slice(0, 180));
  }
  assert.equal((state.tables.datasets ?? []).length, 0);
  assert.equal((state.tables.audit_events ?? []).length, 0);
});

test("microbiome bundle cannot be registered into another owner's project", async () => {
  const ownerA = await ownerOf(TOKEN_A);
  const ownerB = await ownerOf(TOKEN_B);
  const { env, state } = newWorkspaceEnv(seed(ownerA, ownerB));
  const response = await handleCreateDatasetBundle(
    makeRequest("POST", "/api/workspace/projects/" + PROJECT_B + "/datasets", TOKEN_A, validMicrobiomeBundle()),
    env, PROJECT_B, { idFactory: idsFactory() }
  );
  assert.equal(response.status, 404);
  assert.equal((state.tables.datasets ?? []).length, 0);
  assert.equal((state.tables.audit_events ?? []).length, 0);
});

test("failed D1 batch leaves no partial microbiome bundle or audit rows", async () => {
  const owner = await ownerOf(TOKEN_A);
  const { env, state, db } = newWorkspaceEnv(seed(owner, await ownerOf(TOKEN_B)));
  db.failBatchAtIndex = 2;
  const response = await handleCreateDatasetBundle(
    makeRequest("POST", "/api/workspace/projects/" + PROJECT_A + "/datasets", TOKEN_A, validMicrobiomeBundle()),
    env, PROJECT_A, { idFactory: idsFactory() }
  );
  assert.equal(response.status, 500);
  assert.equal((state.tables.datasets ?? []).length, 0);
  assert.equal((state.tables.audit_events ?? []).length, 0);
  assert.equal(db.state.batchCalls, 1);

  const retry = await handleCreateDatasetBundle(
    makeRequest("POST", "/api/workspace/projects/" + PROJECT_A + "/datasets", TOKEN_A, validMicrobiomeBundle()),
    env, PROJECT_A, { idFactory: idsFactory() }
  );
  assert.equal(retry.status, 201);
  assert.equal((state.tables.datasets ?? []).length, 3);
  assert.equal((state.tables.audit_events ?? []).length, 3);
  assert.equal(db.state.batchCalls, 2);
});
