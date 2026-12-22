// Agent runner tests: the browser carries out an approved plan step by step.
// Executors are test doubles; the engine must keep order, pass outputs on,
// retry only what is safe and never submit the same work twice.
import test from "node:test";
import assert from "node:assert/strict";
import {
  initialAgentRun, approveAgentRun, advanceAgentRun, nextAgentDue, agentProgress, agentSummaryText, MAX_STEP_ERRORS, MAX_STEP_SUMMARY
} from "../public/js/assistant-agent.js";
import { parseAssistantSsePayload } from "../public/js/assistant-sse.js";

const PLAN = {
  kind: "agent_plan",
  plan_id: "agent_0123456789abcdef",
  tasks: ["sequence statistics", "16S identification with taxonomy", "a phylogenetic tree"],
  input: { kind: "dna", records: 3, valid_records: 3, invalid_records: 0, distinct: 3 },
  steps: [
    { id: "sequence_stats", title: "Sequence statistics", depends_on: [], status: "succeeded", summary: "3 of 3 records valid" },
    { id: "blast_16s", title: "Find closest 16S matches (NCBI BLASTN)", depends_on: [], status: "waiting" },
    { id: "taxonomy", title: "Taxonomy from the BLAST hits", depends_on: ["blast_16s"], status: "waiting" },
    { id: "phylogeny", title: "Phylogenetic tree (MAFFT + IQ-TREE)", depends_on: [], status: "waiting" }
  ],
  unsupported: [],
  notes: []
};

function clock(start = 1_000_000) {
  let value = start;
  const now = () => value;
  now.advance = (ms) => { value += ms; };
  return now;
}

async function drain(plan, run, executors, now, limit = 50) {
  for (let i = 0; i < limit && run.state === "running"; i += 1) {
    const due = nextAgentDue(plan, run);
    if (due !== null && due > now()) now.advance(due - now());
    await advanceAgentRun(plan, run, executors, { now, context: { fasta: ">a\nACGT", filename: "x.fasta" } });
  }
}

test("nothing runs before approval; approval queues only the waiting steps", async () => {
  const run = initialAgentRun(PLAN);
  assert.equal(run.state, "ready");
  assert.equal(run.steps.sequence_stats.status, "succeeded");
  let calls = 0;
  const executors = { blast_16s: { start: async () => { calls += 1; return { status: "running" }; } } };
  assert.equal(await advanceAgentRun(PLAN, run, executors), false);
  assert.equal(calls, 0);
  approveAgentRun(run);
  assert.equal(run.state, "running");
  assert.deepEqual(Object.fromEntries(Object.entries(run.steps).map(([id, step]) => [id, step.status])),
    { sequence_stats: "succeeded", blast_16s: "queued", taxonomy: "queued", phylogeny: "queued" });
});

test("steps run in order, outputs flow to the step that needs them, and the summary uses real results", async () => {
  const now = clock();
  const log = [];
  const executors = {
    blast_16s: {
      start: async () => { log.push("blast.start"); return { status: "running", job: { rid: "RID1" }, next_at: now() + 1000 }; },
      poll: async ({ job }) => { log.push("blast.poll"); return { status: "succeeded", summary: `NCBI request ${job.rid}: 2 hit rows`, output: { rid: job.rid, tsv: "q1\tNR_1\t99.8" } }; }
    },
    taxonomy: {
      start: async ({ outputs }) => { log.push(`taxonomy.start:${outputs.blast_16s.tsv}`); return { status: "succeeded", summary: "query 1: Bacillus subtilis (99.8% identity)" }; }
    },
    phylogeny: {
      start: async ({ fasta, filename }) => { log.push(`tree.start:${filename}:${fasta.length}`); return { status: "running", job: { id: "g1" }, next_at: now() + 5000 }; },
      poll: async () => { log.push("tree.poll"); return { status: "succeeded", summary: "tree with 3 tips, validation PASS" }; }
    }
  };
  const run = approveAgentRun(initialAgentRun(PLAN), { now });
  await drain(PLAN, run, executors, now);
  assert.equal(run.state, "finished");
  assert.deepEqual(log, ["blast.start", "tree.start:x.fasta:7", "blast.poll", "taxonomy.start:q1\tNR_1\t99.8", "tree.poll"]);
  assert.deepEqual(agentProgress(PLAN, run), { total: 4, done: 4, succeeded: 4, running: 0, failed: 0 });
  const summary = agentSummaryText(PLAN, run);
  assert.match(summary, /Taxonomy from the BLAST hits: Done \(query 1: Bacillus subtilis \(99\.8% identity\)\)/);
  assert.match(summary, /Phylogenetic tree \(MAFFT \+ IQ-TREE\): Done \(tree with 3 tips, validation PASS\)/);
  assert.doesNotMatch(summary, /ACGT/);
});

test("a failed step skips the steps that need it, while independent steps still finish", async () => {
  const now = clock();
  let taxonomyCalls = 0;
  const executors = {
    blast_16s: { start: async () => ({ status: "failed", message: "NCBI reported \"failed\" for request RID2." }) },
    taxonomy: { start: async () => { taxonomyCalls += 1; return { status: "succeeded" }; } },
    phylogeny: { start: async () => ({ status: "succeeded", summary: "tree with 3 tips" }) }
  };
  const run = approveAgentRun(initialAgentRun(PLAN), { now });
  await drain(PLAN, run, executors, now);
  assert.equal(run.steps.blast_16s.status, "failed");
  assert.equal(run.steps.taxonomy.status, "skipped");
  assert.match(run.steps.taxonomy.message, /Skipped because "Find closest 16S matches \(NCBI BLASTN\)" did not finish/);
  assert.equal(taxonomyCalls, 0);
  assert.equal(run.steps.phylogeny.status, "succeeded");
  assert.match(agentSummaryText(PLAN, run), /Find closest 16S matches \(NCBI BLASTN\): Failed \(NCBI reported "failed" for request RID2\.\)/);
});

test("a status check that keeps failing is retried with backoff, then reported", async () => {
  const now = clock();
  let polls = 0;
  const executors = {
    blast_16s: {
      start: async () => ({ status: "running", job: { rid: "RID3" }, next_at: now() }),
      poll: async () => { polls += 1; throw Object.assign(new Error("Status check failed (503)."), { transient: true }); }
    },
    taxonomy: { start: async () => ({ status: "succeeded" }) },
    phylogeny: { start: async () => ({ status: "succeeded" }) }
  };
  const run = approveAgentRun(initialAgentRun(PLAN), { now });
  await drain(PLAN, run, executors, now, 100);
  assert.equal(polls, MAX_STEP_ERRORS);
  assert.equal(run.steps.blast_16s.status, "failed");
  assert.match(run.steps.blast_16s.message, /Stopped after 6 attempts: Status check failed \(503\)\./);
  assert.equal(run.steps.taxonomy.status, "skipped");
});

test("an unconfirmed submission is never sent again; a refused one that sent nothing is retried", async () => {
  const now = clock();
  let treeStarts = 0;
  let blastStarts = 0;
  const executors = {
    blast_16s: {
      start: async () => {
        blastStarts += 1;
        if (blastStarts === 1) throw Object.assign(new Error("NCBI asked us to wait."), { transient: true, retryAfterMs: 10000 });
        return { status: "succeeded", output: { rid: "RID4", no_hits: true }, summary: "no hits" };
      }
    },
    taxonomy: { start: async ({ outputs }) => (outputs.blast_16s.no_hits ? { status: "skipped", message: "NCBI found no hits, so there was nothing to classify." } : { status: "succeeded" }) },
    phylogeny: {
      start: async () => { treeStarts += 1; throw Object.assign(new Error("Galaxy did not confirm the submission (network error)."), { unconfirmed: true }); }
    }
  };
  const run = approveAgentRun(initialAgentRun(PLAN), { now });
  await drain(PLAN, run, executors, now);
  assert.equal(treeStarts, 1);
  assert.equal(run.steps.phylogeny.status, "failed");
  assert.match(run.steps.phylogeny.message, /may already have been received, so it was not sent again/);
  assert.equal(blastStarts, 2);
  assert.equal(run.steps.taxonomy.status, "skipped");
  assert.match(run.steps.taxonomy.message, /no hits/);
});

test("a plan whose steps all ran on the platform is already finished", () => {
  const run = initialAgentRun({ steps: [{ id: "sequence_stats", title: "Sequence statistics", status: "succeeded", depends_on: [] }] });
  assert.equal(run.state, "finished");
  assert.equal(nextAgentDue({ steps: [] }, run), null);
});

test("a long step summary reaches the model whole: every one of six records is kept", async () => {
  const plan = {
    input: { kind: "protein", records: 6 },
    steps: [{ id: "protein_annotation", title: "Protein families and domains (InterPro)", depends_on: [], status: "waiting" }]
  };
  const line = (n) => `protein ${n} (300 aa): ${"Family name with a long description; ".repeat(4).slice(0, 170)}`;
  const long = [1, 2, 3, 4, 5, 6].map(line).join(" | ");
  assert.ok(long.length > 1000 && long.length <= MAX_STEP_SUMMARY);
  const now = clock();
  const run = approveAgentRun(initialAgentRun(plan), { now });
  await drain(plan, run, { protein_annotation: { start: async () => ({ status: "succeeded", summary: long }) } }, now);
  assert.equal(run.state, "finished");
  assert.equal(run.steps.protein_annotation.summary, long);
  assert.match(agentSummaryText(plan, run), /protein 6 \(300 aa\)/);
});

test("the summary for the model keeps pasted-data labels out of line starts", () => {
  const plan = { steps: [{ id: "taxonomy", title: "Taxonomy", depends_on: [], status: "succeeded" }] };
  const run = initialAgentRun(plan);
  run.steps.taxonomy.summary = "x";
  const text = agentSummaryText({ ...plan, notes: ["hits: 3"] }, run);
  assert.doesNotMatch(text, /^\s*hits\s*:/im);
});

test("the SSE parser keeps a well-formed plan and drops unknown steps and fields", () => {
  const event = {
    tool_id: "workflow.agent-plan", status: "ok", execution_location: "prepared handoff",
    handoff: {
      ...PLAN, page: "research-assistant.html", filename: "my file.fasta", destinations: ["NCBI BLAST (16S rRNA database)"],
      needs_approval: true, injected: "<script>",
      steps: [...PLAN.steps, { id: "rm_rf", title: "Delete", status: "waiting", depends_on: [] }],
      payload: { filename: "my file.fasta", fasta_text: ">a\nACGT" }
    }
  };
  const parsed = parseAssistantSsePayload(JSON.stringify(event), "tool");
  assert.equal(parsed.type, "tool");
  const handoff = parsed.tool.handoff;
  assert.equal(handoff.kind, "agent_plan");
  assert.equal(handoff.filename, "my_file.fasta");
  assert.deepEqual(handoff.steps.map((step) => step.id), ["sequence_stats", "blast_16s", "taxonomy", "phylogeny"]);
  assert.equal(handoff.injected, undefined);
  assert.equal(handoff.payload.fasta_text, ">a\nACGT");
  const bad = parseAssistantSsePayload(JSON.stringify({ ...event, handoff: { ...event.handoff, plan_id: "agent_x" } }), "tool");
  assert.equal(bad.tool.handoff, undefined);
});
