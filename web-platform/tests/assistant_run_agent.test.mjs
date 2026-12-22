import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import {
  compactMicrobiomeResult, microbiomePayload, microbiomeSummaryText, missingMicrobiomeFiles,
  readMicrobiomeFiles, runProteinAnnotation, startMicrobiomeRun, stepMicrobiomeRun
} from "../public/js/assistant-run-agent.js";
import { requiredAssistantTool } from "../functions/api/assistant/index.js";

const RUN = "job_0123456789abcdef";
const reads = "@r1\n" + "ACGT".repeat(30) + "\n+\n" + "I".repeat(120) + "\n";
const barcodes = "@r1\nACGTACGTACGT\n+\nIIIIIIIIIIII\n";
const metadata = "sample-id\tbarcode-sequence\nS1\tACGTACGTACGT\n";
const file = (name, content) => new File([content], name);
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
function server(routes) {
  const calls = [];
  return { calls, fetchImpl: async (url, init = {}) => {
    const path = String(url).split("/").at(-1).split("?")[0];
    calls.push({ path, body: init.body ? JSON.parse(init.body) : null });
    const answer = routes[path];
    if (!answer) throw new Error("unexpected " + url);
    return reply(...[].concat(typeof answer === "function" ? answer(calls) : answer));
  } };
}

test("attached files are sorted into reads, barcodes and metadata by name or read length", async () => {
  const named = await readMicrobiomeFiles([file("barcodes.fastq.gz", gzipSync(barcodes)), file("meta.tsv", metadata), file("reads.fastq", reads)]);
  assert.equal(named.reads.text, reads);
  assert.equal(named.barcodes.text, barcodes);
  assert.deepEqual(missingMicrobiomeFiles(named), []);
  const unnamed = await readMicrobiomeFiles([file("a.fastq", barcodes), file("b.fastq", reads), file("notes.txt", "hello")]);
  assert.equal(unnamed.reads.name, "b.fastq");
  assert.equal(unnamed.barcodes.name, "a.fastq");
  assert.deepEqual(missingMicrobiomeFiles(unnamed), ["sample metadata (TSV)"]);
});

test("one click checks, approves and starts the run with the attached files", async () => {
  const inputs = await readMicrobiomeFiles([file("reads.fastq", reads), file("barcodes.fastq", barcodes), file("m.tsv", metadata)]);
  const api = server({ plan: { validation: { status: "pass" } }, consent: { consent: { id: "c1" } }, run: [{ run_id: RUN, status: "running" }, 202] });
  const run = await startMicrobiomeRun(microbiomePayload(inputs), { fetchImpl: api.fetchImpl });
  assert.deepEqual(api.calls.map((call) => call.path), ["plan", "consent", "run"]);
  assert.equal(api.calls[2].body.reads_text, reads);
  assert.equal(api.calls[2].body.consent_id, "c1");
  assert.equal(api.calls[2].body.retry_failed, undefined);
  assert.equal(run.run_id, RUN);
  assert.equal(run.state, "running");
});

test("files that fail the check or are too large are never sent to Galaxy", async () => {
  const bad = server({ plan: { validation: { status: "fail", errors: ["Sample S2 has no reads."] } } });
  await assert.rejects(startMicrobiomeRun({ reads_text: reads }, { fetchImpl: bad.fetchImpl }), /Sample S2 has no reads.*Nothing was sent/);
  assert.equal(bad.calls.length, 1);
  const none = server({});
  await assert.rejects(startMicrobiomeRun({ reads_text: "A".repeat(140000) }, { fetchImpl: none.fetchImpl }), /up to 128 KB/);
  assert.equal(none.calls.length, 0);
});

test("a run that failed before needs another click, which asks for a new run", async () => {
  const api = server({ plan: { validation: { status: "pass" } }, consent: { consent: { id: "c1" } },
    run: (calls) => (calls.at(-1).body.retry_failed ? { run_id: RUN, status: "running" } : { run_id: RUN, status: "failed", deduped: true }) });
  const first = await startMicrobiomeRun({}, { fetchImpl: api.fetchImpl });
  assert.equal(first.state, "failed");
  assert.equal(first.retry, true);
  assert.equal((await startMicrobiomeRun({}, { fetchImpl: api.fetchImpl, retryFailed: true })).state, "running");
});

test("following a run advances it once per step and ends with the stored result only", async () => {
  let polls = 0;
  const api = server({ advance: {}, status: () => ({ status: ++polls < 2 ? "running" : "succeeded", next_operation: "poll_current_job",
    steps: [{ step_id: "demux", status: polls < 2 ? "running" : "succeeded" }] }),
    result: { asv: { sample_count: 1, feature_count: 3, total_assignable_reads: 34 }, rarefaction: { applied: { depth: 9 } },
      composition: { available: true, samples: [{ sample_id: "S1", taxa: [{ taxon: "Firmicutes", fraction: 0.5 }] }] },
      alpha: { samples: [{ sample_id: "S1", observed_features: 3, shannon: 1.5 }] },
      pcoa: { available: false, coordinates: [] }, unavailable_reasons: ["pcoa: one sample"] } });
  const first = await stepMicrobiomeRun({ run_id: RUN }, { fetchImpl: api.fetchImpl, now: () => 1000 });
  assert.equal(first.state, "running");
  assert.equal(first.next_check_at, 16000);
  const last = await stepMicrobiomeRun(first, { fetchImpl: api.fetchImpl });
  assert.equal(last.state, "succeeded");
  assert.deepEqual(api.calls.map((call) => call.path), ["advance", "status", "advance", "status", "result"]);
  assert.deepEqual(api.calls[0].body, { run_id: RUN, approved: true });
  assert.equal(last.result.rarefied_to, 9);
  assert.deepEqual(last.result.composition, [{ sample: "S1", top: ["Firmicutes 50.0%"] }]);
  const text = microbiomeSummaryText(last.result);
  assert.match(text, /Shannon 1.5/);
  assert.match(text, /Missing: pcoa: one sample/);
  assert.equal(requiredAssistantTool(text), null, "the explanation request must reach the model, not a tool route");
});

test("a result without counts shows nothing in their place", () => {
  const empty = compactMicrobiomeResult({ asv: { available: false }, composition: { available: false, samples: [] } });
  assert.equal(empty.samples, null);
  assert.equal(empty.rarefied_to, null);
  assert.deepEqual([empty.composition, empty.alpha, empty.pcoa], [[], [], []]);
});

test("protein annotation uses the read-only published-match route", async () => {
  const api = server({ annotate: { status: "succeeded", run_id: RUN, proteins: [{ id: "P1", length: 147,
    annotation: { features: [{}], entries: [{ accession: "IPR000971", type: "Domain", description: "Globin", locations: [{ start: 3, end: 147 }] }] } }] } });
  const run = await runProteinAnnotation({ fasta: ">P1\nMVHLTPEEK" }, { fetchImpl: api.fetchImpl });
  assert.equal(api.calls[0].body.route, "precomputed");
  assert.deepEqual(run.proteins[0].entries, [{ accession: "IPR000971", type: "Domain", name: "Globin (3–147)" }]);
});

test("a complete set of attached files gets a reply that points at the Run button, and no raw read reaches the model", async () => {
  const { prepareAssistantAttachments } = await import("../public/js/assistant-attachments.js");
  const { readFileSync } = await import("node:fs");
  const { onRequest } = await import("../functions/api/assistant/index.js");
  const { promptText } = await prepareAssistantAttachments([file("reads.fastq", reads), file("barcodes.fastq", barcodes), file("m.tsv", metadata)]);
  const note = readFileSync(new URL("../public/js/research-assistant.js", import.meta.url), "utf8").match(/APP NOTE: the app holds a complete input set[^"]*/)[0];
  let sent = 0;
  const response = await onRequest({ request: new Request("https://app.test/api/assistant/chat", { method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://app.test" },
    body: JSON.stringify({ message: `Run the microbiome analysis on these files\n\n${promptText}\n\n${note}`, stream: false }) }),
  env: {}, data: { assistantAdapter: { config: () => ({ enabled: true, configured: true }), chat: async () => { sent += 1; return {}; } } } });
  assert.match((await response.json()).reply, /Select Run analysis below/);
  assert.equal(sent, 0);
});
