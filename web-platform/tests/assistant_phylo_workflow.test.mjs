import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import {
  sha256Hex,
  submitPhyloChatWorkflow,
  readPhyloProviderJob,
  resumePhyloChatWorkflow,
  compactPhyloChatResult,
  advancePhyloChatWorkflow
} from "../public/js/assistant-phylo-workflow.js";

const FASTA = ">taxon_a\nACGTACGTACGTACGT\n>taxon_b\nACGTACGTTCGTACGT\n>taxon_c\nACGTTCGTACGTACGT\n";
const PLAN = "plan_0123456789abcdef";
const MAFFT = "mafft-job-001";
const IQTREE = "iqtree-job-001";
const HASH = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

test("browser FASTA fingerprint uses SHA-256 and fails closed without secure crypto", async () => {
  assert.equal(await sha256Hex("abc", webcrypto), HASH);
  await assert.rejects(() => sha256Hex("abc", {}), /fingerprinting is unavailable/);
});

test("initial Galaxy workflow submit is explicit, hash-bound and calls only the existing Worker run endpoint", async () => {
  let calls = 0;
  let captured;
  const fetchImpl = async (url, init) => {
    calls += 1;
    captured = { url, init };
    return jsonResponse({
      plan_id: PLAN,
      history_id: "history-01",
      input_sha256: await sha256Hex(FASTA, webcrypto),
      workflow_completed: false,
      provenance: [{ step_id: "galaxy_mafft", status: "running", provider_job_id: MAFFT }]
    }, 202);
  };
  const result = await submitPhyloChatWorkflow({
    fasta: FASTA, filename: "chat-input.fasta", objective: "Build a phylogenetic tree"
  }, { fetchImpl, cryptoImpl: webcrypto });
  assert.equal(calls, 1);
  assert.equal(captured.url, "/api/ai/workflows/phylo/run");
  assert.equal(captured.init.method, "POST");
  const payload = JSON.parse(captured.init.body);
  assert.equal(payload.fasta_text, FASTA);
  assert.equal(payload.approved, true);
  assert.equal(payload.consent_granted, true);
  assert.equal(payload.sequence_type, "dna");
  assert.equal(payload.reviewed_input_sha256, result.reviewed_input_sha256);
  assert.equal(result.status, 202);
  assert.equal(result.body.provenance[0].provider_job_id, MAFFT);
});

test("invalid or oversized FASTA is rejected locally before any Galaxy request", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return jsonResponse({}); };
  await assert.rejects(() => submitPhyloChatWorkflow({ fasta: "" }, { fetchImpl, cryptoImpl: webcrypto }));
  await assert.rejects(() => submitPhyloChatWorkflow({ fasta: "A".repeat(65537) }, { fetchImpl, cryptoImpl: webcrypto }));
  assert.equal(calls, 0);
});

test("Galaxy job status lookup is read-only and reports success/failure accurately", async () => {
  const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push({ url, init });
    return jsonResponse({ body: JSON.stringify({ state: "ok" }) });
  };
  const result = await readPhyloProviderJob(MAFFT, PLAN, { fetchImpl });
  assert.equal(result.status, "succeeded");
  assert.match(urls[0].url, /\/api\/ai\/workflows\/phylo\/tool\?job_id=mafft-job-001&plan_id=plan_0123456789abcdef/);
  assert.equal(urls[0].init.method, "GET");
  assert.equal(urls.length, 1);
});

test("resuming Galaxy jobs requires the same FASTA fingerprint and carries the existing job IDs", async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return jsonResponse({ plan_id: PLAN, workflow_completed: true, provenance: [] });
  };
  const reviewed = await sha256Hex(FASTA, webcrypto);
  const result = await resumePhyloChatWorkflow({
    fasta: FASTA,
    filename: "chat-input.fasta",
    objective: "Build a tree",
    reviewedInputHash: reviewed,
    historyId: "history-01",
    mafftJobId: MAFFT,
    iqtreeJobId: IQTREE
  }, { fetchImpl, cryptoImpl: webcrypto });
  const body = JSON.parse(captured.init.body);
  assert.equal(captured.url, "/api/ai/workflows/phylo/run");
  assert.equal(body.approved, true);
  assert.equal(body.consent_granted, true);
  assert.equal(body.resume_provider_job_id, MAFFT);
  assert.equal(body.resume_iqtree_provider_job_id, IQTREE);
  assert.equal(body.history_id, "history-01");
  assert.equal(result.body.workflow_completed, true);
  let calls = 0;
  await assert.rejects(() => resumePhyloChatWorkflow({
    fasta: FASTA + "A",
    reviewedInputHash: reviewed,
    historyId: "history-01",
    mafftJobId: MAFFT
  }, { fetchImpl: async () => { calls += 1; return jsonResponse({}); }, cryptoImpl: webcrypto }),
  /FASTA changed after the Galaxy run was approved/);
  assert.equal(calls, 0, "a changed FASTA must never be resumed");
});

test("compact result retains bounded genuine metrics and outputs but not biological input", () => {
  const compact = compactPhyloChatResult({
    plan_id: PLAN,
    history_id: "history-01",
    input_sha256: "a".repeat(64),
    workflow_completed: true,
    provenance: [
      { step_id: "galaxy_mafft", status: "succeeded", provider_job_id: MAFFT, tool_version: "1.2.3" },
      { step_id: "galaxy_iqtree", status: "succeeded", provider_job_id: IQTREE, tool_version: "2.3.6" }
    ],
    validation: {
      status: "pass",
      alignment: { valid: true, records: 3, lengths: [120, 120, 120] },
      tree: { valid: true, taxa: ["taxon_a", "taxon_b", "taxon_c"] },
      warnings: []
    },
    metrics: { alignment: { length: 120 }, tree: { taxa: 3 } },
    tree_newick: "(taxon_a,taxon_b,taxon_c);",
    alignment_text: ">taxon_a\nACGT\n",
    raw_fasta: FASTA,
    sequence: FASTA
  });
  assert.equal(compact.state, "completed");
  assert.equal(compact.validation.alignment_records, 3);
  assert.equal(compact.validation.tree_taxa.length, 3);
  assert.equal(compact.provider_jobs.mafft, MAFFT);
  assert.equal(compact.provider_jobs.iqtree, IQTREE);
  assert.equal(compact.tree_download_available, true);
  assert.equal(JSON.stringify(compact).includes(FASTA), false);
  assert.equal(JSON.stringify(compact).includes("raw_fasta"), false);
});

test("after MAFFT succeeds, chat resumes the existing MAFFT job to continue IQ-TREE instead of submitting a new MAFFT job", async () => {
  let postPayload;
  const run = {
    state: "pending",
    reviewed_input_sha256: await sha256Hex(FASTA, webcrypto),
    plan_id: PLAN,
    history_id: "history-01",
    filename: "chat-input.fasta",
    objective: "Build a tree",
    provider_jobs: { mafft: MAFFT, iqtree: null },
    provenance: [{ step_id: "galaxy_mafft", status: "succeeded", provider_job_id: MAFFT }]
  };
  const fetchImpl = async (url, init) => {
    assert.equal(url, "/api/ai/workflows/phylo/run");
    postPayload = JSON.parse(init.body);
    return jsonResponse({
      plan_id: "plan_fedcba9876543210",
      history_id: "history-01",
      input_sha256: run.reviewed_input_sha256,
      workflow_completed: false,
      provenance: [
        { step_id: "galaxy_mafft", status: "succeeded", provider_job_id: MAFFT },
        { step_id: "galaxy_iqtree", status: "running", provider_job_id: IQTREE }
      ]
    }, 202);
  };
  const result = await advancePhyloChatWorkflow(run, { fasta: FASTA, filename: run.filename, objective: run.objective }, {
    fetchImpl, cryptoImpl: webcrypto
  });
  assert.equal(result.kind, "pending");
  assert.equal(result.run.provider_jobs.iqtree, IQTREE);
  assert.equal(postPayload.resume_provider_job_id, MAFFT);
  assert.equal(postPayload.resume_iqtree_provider_job_id, undefined);
  assert.equal(postPayload.approved, true);
  assert.equal(postPayload.consent_granted, true);
});

test("when both Galaxy jobs succeeded, chat resumes both original IDs to retrieve verified results read-only", async () => {
  const run = {
    state: "pending",
    reviewed_input_sha256: await sha256Hex(FASTA, webcrypto),
    plan_id: PLAN,
    history_id: "history-01",
    filename: "chat-input.fasta",
    objective: "Build a tree",
    provider_jobs: { mafft: MAFFT, iqtree: IQTREE },
    provenance: [
      { step_id: "galaxy_mafft", status: "running", provider_job_id: MAFFT },
      { step_id: "galaxy_iqtree", status: "running", provider_job_id: IQTREE }
    ]
  };
  const captured = [];
  const fetchImpl = async (url, init = {}) => {
    captured.push({ url, init });
    if (init.method === "POST") {
      return jsonResponse({
        plan_id: PLAN, history_id: "history-01", input_sha256: run.reviewed_input_sha256,
        workflow_completed: true,
        validation: { status: "pass", alignment: { valid: true, records: 3 }, tree: { valid: true, taxa: ["a", "b", "c"] } },
        provenance: [{ step_id: "galaxy_mafft", status: "succeeded", provider_job_id: MAFFT },
          { step_id: "galaxy_iqtree", status: "succeeded", provider_job_id: IQTREE }],
        tree_newick: "(a,b,c);"
      }, 200);
    }
    return jsonResponse({ body: JSON.stringify({ state: "ok" }) }, 200);
  };
  const result = await advancePhyloChatWorkflow(run, { fasta: FASTA, filename: run.filename, objective: run.objective }, {
    fetchImpl, cryptoImpl: webcrypto
  });
  assert.equal(result.kind, "completed");
  assert.equal(result.run.state, "completed");
  const post = captured.find((item) => item.init.method === "POST");
  const payload = JSON.parse(post.init.body);
  assert.equal(payload.resume_provider_job_id, MAFFT);
  assert.equal(payload.resume_iqtree_provider_job_id, IQTREE);
  assert.equal(captured.filter((item) => item.init.method === "GET").length, 2);
});

test("a failed Galaxy job is terminal and does not trigger another workflow submission", async () => {
  const run = {
    state: "pending", plan_id: PLAN, history_id: "history-01",
    provider_jobs: { mafft: MAFFT, iqtree: null },
    provenance: [{ step_id: "galaxy_mafft", status: "running", provider_job_id: MAFFT }]
  };
  let posts = 0;
  const result = await advancePhyloChatWorkflow(run, { fasta: FASTA }, {
    fetchImpl: async (url, init) => {
      if (init.method === "POST") posts += 1;
      return jsonResponse({ body: JSON.stringify({ state: "error" }) });
    },
    cryptoImpl: webcrypto
  });
  assert.equal(result.kind, "failed");
  assert.equal(posts, 0);
});

test("a lost resume response is marked unknown so the researcher is not offered a duplicate run", async () => {
  const run = {
    state: "pending",
    reviewed_input_sha256: await sha256Hex(FASTA, webcrypto),
    plan_id: PLAN,
    history_id: "history-01",
    filename: "chat-input.fasta",
    objective: "Build a tree",
    provider_jobs: { mafft: MAFFT, iqtree: null },
    provenance: [{ step_id: "galaxy_mafft", status: "succeeded", provider_job_id: MAFFT }]
  };
  await assert.rejects(
    () => advancePhyloChatWorkflow(run, { fasta: FASTA, filename: run.filename, objective: run.objective }, {
      fetchImpl: async () => { throw new TypeError("network connection lost"); },
      cryptoImpl: webcrypto
    }),
    (error) => error.code === "resume_submission_unknown"
  );
});
