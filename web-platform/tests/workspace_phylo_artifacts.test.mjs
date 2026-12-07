import test from "node:test";
import assert from "node:assert/strict";
import { handleGetWorkspaceArtifacts } from "../functions/api/workspace/runs/[id]/artifacts.js";
import { makeRequest, TOKEN_A, TOKEN_B, ownerOf, newWorkspaceEnv } from "./helpers/workspace.mjs";

const RUN = "run_1111111111111111";
const DATASET_ALIGNMENT = "a".repeat(32);
const DATASET_TREE = "b".repeat(32);
const SHA = "c".repeat(64);

async function seed() {
  const ownerA = await ownerOf(TOKEN_A);
  const ownerB = await ownerOf(TOKEN_B);
  const { env, state } = newWorkspaceEnv({
    workspace_runs: [{
      public_id: RUN, project_id: "proj_1111111111111111", owner: ownerA,
      workflow_id: "msa-phylogenetics", workflow_version: "1.0.0",
      state: "succeeded", created_at: "2026-12-07T00:00:00.000Z",
      artifact_refs_json: JSON.stringify([
        { dataset_id: DATASET_ALIGNMENT, name: "MAFFT alignment", kind: "alignment" },
        { dataset_id: DATASET_TREE, name: "IQ-TREE maximum likelihood tree", kind: "tree" }
      ]),
      validation_json: JSON.stringify({ status: "pass" }),
      provenance_json: JSON.stringify({})
    }],
    artifacts: [
      { public_id: "art_1111111111111111", run_id: "job_1111111111111111",
        name: "MAFFT alignment", kind: "alignment", storage_ref: `galaxy:${DATASET_ALIGNMENT}`,
        sha256: SHA, bytes: 12, mime: "text/plain", content: ">a\nACGT\n>b\nACGA\n" },
      { public_id: "art_2222222222222222", run_id: "job_1111111111111111",
        name: "IQ-TREE maximum likelihood tree", kind: "tree", storage_ref: `galaxy:${DATASET_TREE}`,
        sha256: SHA, bytes: 10, mime: "text/plain", content: "(a:0.1,b:0.2);" },
      { public_id: "art_3333333333333333", run_id: "job_1111111111111111",
        name: "private unrelated", kind: "report", storage_ref: "galaxy:dddddddddddddddddddddddddddddddd",
        sha256: SHA, bytes: 5, mime: "text/plain", content: "other" }
    ]
  });
  return { env, state, ownerA, ownerB };
}

test("workspace phylo artifact endpoint returns only owner-scoped persisted output refs", async () => {
  const { env } = await seed();
  const response = await handleGetWorkspaceArtifacts(
    makeRequest("GET", `/api/workspace/runs/${RUN}/artifacts`, TOKEN_A), env, RUN
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.run_id, RUN);
  assert.deepEqual(body.artifacts.map((item) => item.kind).sort(), ["alignment", "tree"]);
  assert.equal(body.artifacts.find((item) => item.kind === "tree").content, "(a:0.1,b:0.2);");
});

test("workspace phylo artifact endpoint hides another owner's run", async () => {
  const { env } = await seed();
  const response = await handleGetWorkspaceArtifacts(
    makeRequest("GET", `/api/workspace/runs/${RUN}/artifacts`, TOKEN_B), env, RUN
  );
  assert.equal(response.status, 404);
});

test("workspace phylo artifact endpoint validates run ids and workflow type", async () => {
  const { env } = await seed();
  const invalid = await handleGetWorkspaceArtifacts(makeRequest("GET", "/api/workspace/runs/not-a-run/artifacts"), env, "not-a-run");
  assert.equal(invalid.status, 400);
  const response = await handleGetWorkspaceArtifacts(makeRequest("GET", `/api/workspace/runs/${RUN}/artifacts`, TOKEN_A), env, RUN);
  assert.equal(response.status, 200);
});
