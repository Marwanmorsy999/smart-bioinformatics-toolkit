// Chat-endpoint tests for input recognition, public lookups and ID grounding.
// Offline: the model is an explicit test double and no service is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { onChat, sequencesWereSupplied } from "../functions/api/assistant/index.js";
import { executeTool } from "../functions/api/assistant/tools.js";
import { ZERO_COST_ENV } from "./helpers/zero-cost-env.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

async function ask(message, { chat, frames, fetch, stream = false } = {}) {
  const requests = [];
  const adapter = {
    config: () => ({ enabled: true, configured: true, selected_model: "auto" }),
    chat: async (request) => { requests.push(request); return { model: "auto", finish_reason: "stop", ...chat(requests.length, request) }; },
    openChatStream: async (request) => {
      requests.push(request);
      return {
        async* events() {
          for (const content of frames) {
            const raw = JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
            yield { kind: "chunk", raw, has_tool_delta: false, model: "auto" };
          }
          yield { kind: "done" };
        },
        summary: () => ({ model: "auto", text: frames.join(""), tool_calls: [], finish_reason: "stop" }),
        cleanup() {}
      };
    }
  };
  const response = await onChat({
    request: new Request("https://worker.example.test/api/assistant/chat", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message, stream })
    }),
    env: {
      ASSETS: { fetch() {} }, BLAST_DB: {}, NINEROUTER_ENABLED: "true", NINEROUTER_MODEL: "auto",
      NINEROUTER_BASE_URL: "https://router.example.test/v1", NINEROUTER_API_KEY: "test-key-not-real",
      ...ZERO_COST_ENV, FETCH_IMPL: fetch ?? (async () => json({}, 404))
    },
    params: {}, next: () => Promise.resolve(), deps: { adapterFactory: () => adapter }
  });
  assert.equal(response.status, 200);
  return { requests, response };
}

const row = (...cells) => cells.join("\t");
const TABLE = [
  row("private_q1", "NR_1", "1280", "Staphylococcus aureus", "99.8", "1500", "1", "1500", "1500", "0.0", "2700"),
  row("private_q1", "NR_2", "1282", "Staphylococcus epidermidis", "97.9", "1500", "1", "1500", "1500", "0.0", "2500")
].join("\n");

test("an unlabelled BLAST table is parsed on the Worker and its best hit reaches the model", async () => {
  const { requests, response } = await ask("What is the best hit for each query?\n" + TABLE, { chat: () => ({ text: "Query 1: NR_1." }) });
  const body = await response.json();
  assert.equal(body.tool_activity[0].tool_id, "microbiome-16s.blast-parse");
  assert.equal(body.tool_activity[0].status, "ok");
  assert.match(body.result_card.summary, /private_q1 → Staphylococcus aureus \(NR_1\), 99\.8%/);
  const sent = JSON.stringify(requests[0].messages);
  assert.match(sent, /Staphylococcus aureus/);
  assert.doesNotMatch(sent, /private_q1|epidermidis/);
});

test("the best hit is the highest-scoring row wherever it appears", async () => {
  const lines = TABLE.split("\n");
  for (const text of [TABLE, [...lines].reverse().join("\n")]) {
    const result = await executeTool("microbiome-16s.blast-parse", { tsv_text: text });
    assert.deepEqual(result.output.best_hit_per_query.map((hit) => hit.subject), ["NR_1"]);
  }
});

test("a phylogenetics validation request runs the validator instead of being refused", async () => {
  const { response } = await ask("Validate this multi FASTA for phylogenetics:\n>a\nACGTACGTACGT\n>b\nACGTACGTACGA\n>c\nACGTACGTACGC",
    { chat: () => ({ text: "Ready." }) });
  const body = await response.json();
  assert.equal(body.tool_activity[0].tool_id, "phylogenetics.validate");
  assert.equal(body.tool_activity[0].status, "ok");
});

test("a public accession question reaches the model with public tools, never private ones", async () => {
  for (const message of ["Which InterPro domains does UniProt P04637 have?", "Validate UniProt accession P04637",
    "For TP53 (UniProt P04637): analyse two InterPro domains, the Gene ID and a PMID."]) {
    const { requests } = await ask(message, { chat: () => ({ text: "Looking it up." }) });
    assert.equal(requests.length, 1, message);
    assert.equal(requests[0].tool_choice, "auto");
    const names = requests[0].tools.map((tool) => tool.function.name);
    assert.ok(names.includes("protein.interpro"));
    assert.ok(!names.includes("protein.annotate") && !names.includes("protein.get_result"));
  }
});

test("stored results stay refused in public chat, in the transport the browser asked for", async () => {
  const message = "Explain this stored protein result job_0123456789abcdef.";
  const plain = await ask(message);
  assert.match((await plain.response.json()).reply, /not executable directly from public chat/);
  const streamed = await ask(message, { stream: true });
  assert.equal(streamed.requests.length, 0);
  assert.match(streamed.response.headers.get("Content-Type"), /text\/event-stream/);
  assert.match(await streamed.response.text(), /not executable directly from public chat[\s\S]*\[DONE\]/);
});

test("invented IDs never reach the browser, buffered or streamed", async () => {
  const text = "Gefitinib is CHEMBL90 and erlotinib is CHEMBL63.";
  const plain = await (await ask("EGFR drugs with ChEMBL IDs?", { chat: () => ({ text }) })).response.json();
  assert.doesNotMatch(plain.reply, /CHEMBL\d/);
  assert.match(plain.reply, /2 database IDs were removed/);
  const { response } = await ask("EGFR drugs with ChEMBL IDs?", { stream: true, frames: ["Gefitinib is CH", "EMBL", "90 and erlotinib is CHEMBL6", "3."] });
  const reply = [...(await response.text()).matchAll(/^data: (\{.*)$/gm)]
    .map((match) => JSON.parse(match[1]).choices?.[0]?.delta?.content ?? "").join("");
  assert.doesNotMatch(reply, /CHEMBL\d/);
  assert.match(reply, /^Gefitinib is \[unverified ID removed\] and erlotinib is \[unverified ID removed\]\./);
  assert.match(reply, /2 database IDs were removed/);
});

test("IDs returned by a real lookup or typed by the researcher are kept", async () => {
  const fetch = async () => json({ hitCount: 1, resultList: { result: [{ id: "12345678", source: "MED", pmid: "12345678", title: "A paper" }] } });
  const { response } = await ask("Find a paper about CHEMBL939", {
    fetch,
    chat: (round) => round === 1
      ? { text: "", tool_calls: [{ id: "c1", function: { name: "literature.search", arguments: JSON.stringify({ query: "gefitinib" }) } }] }
      : { text: "For CHEMBL939 see PMID 12345678, not PMID 87654321." }
  });
  const { reply } = await response.json();
  assert.match(reply, /^For CHEMBL939 see PMID 12345678, not PMID \[unverified ID removed\]\./);
});

test("page names open the matching page and unknown names list the valid ones", async () => {
  const opened = await executeTool("site.open_tool", { tool_id: "microbiome.html" });
  assert.equal(opened.links[0].href, "microbiome.html");
  for (const id of ["constructor", "nope"]) {
    const unknown = await executeTool("site.open_tool", { tool_id: id });
    assert.equal(unknown.error.code, "unknown_tool");
    assert.match(unknown.error.message, /microbiome/);
  }
});

const streamedText = async (response) => [...(await response.text()).matchAll(/^data: (\{.*)$/gm)]
  .map((match) => JSON.parse(match[1]).choices?.[0]?.delta?.content ?? "").join("");

test("a request to browse is answered with the limitation first, and ordinary requests are not", async () => {
  for (const [message, expected] of [
    ["Open https://example.org/page and summarise it", /^I can't open web pages\./],
    ["Search the web for the latest QIIME 2 release", /^I can't search the web\./],
    ["What is GC content?", /^Answer\.$/]]) {
    const plain = await (await ask(message, { chat: () => ({ text: "Answer." }) })).response.json();
    assert.match(plain.reply, expected);
    const { response } = await ask(message, { stream: true, frames: ["Ans", "wer."] });
    assert.match(await streamedText(response), expected);
  }
});

test("an empty model reply after a completed tool shows the real result", async () => {
  const message = "Validate this multi FASTA for phylogenetics:\n>a\nACGTACGTACGT\n>b\nACGTACGTACGA\n>c\nACGTACGTACGC";
  const plain = await (await ask(message, { chat: () => ({ text: "" }) })).response.json();
  assert.match(plain.reply, /No explanation was written\. The completed result is: 3 of 3/);
  const { response } = await ask(message, { stream: true, frames: [] });
  assert.match(await streamedText(response), /The completed result is: 3 of 3/);
});

test("a sequence tool never runs on sequences the model wrote itself", async () => {
  const invented = ">Sequence_1\nATGCGTACGTTAGCATCGATCGATGCATGCATCGATCGTAGCTAGCTAGCTAGCATCG\n>Sequence_2\nATGCGTACGTTAGCATCGATCGATGCATGCATCGATCGTAGCTAGCTAGCTAGCATCG";
  const message = "Compute sequence statistics for my GenBank file.\n\nATTACHED FILE CONTENTS\n"
    + "phiX174.gb: GenBank record, 1 locus, 5386 bp, circular DNA (summary only; the sequence is not included).";
  const { requests, response } = await ask(message, {
    chat: (round) => round === 1
      ? { text: "", tool_calls: [{ id: "c1", function: { name: "sequence-stats.profile", arguments: JSON.stringify({ sequence_type: "dna", filename: "x.fasta", fasta_text: invented }) } }] }
      : { text: "I could not run the statistics: the sequences are not in your file contents. Please attach them as FASTA." }
  });
  const body = await response.json();
  const call = body.tool_activity.find((item) => item.tool_id === "sequence-stats.profile");
  assert.ok(call, JSON.stringify(body.tool_activity));
  assert.equal(call.status, "error");
  assert.equal(call.error?.code ?? call.error_code, "sequence_not_supplied");
  assert.equal(body.result_card?.kind === "sequence_profile", false, "no statistics card for invented sequences");
  assert.match(JSON.stringify(requests[1]?.messages ?? []), /never made up/);
});

test("sequences the researcher supplied pass the check, also after a faithful reformat", () => {
  const origin = "ORIGIN\n        1 gagttttatc gcttccatga cgcagaagtt aacactttcg\n       41 gatatttctg atgagtcgaa\n//";
  const supplied = origin.replace(/[^A-Za-z]/g, "").toUpperCase();
  assert.equal(sequencesWereSupplied({ fasta_text: ">phiX\nGAGTTTTATCGCTTCCATGACGCAGAAGTTAACACTTTCGGATATTTCTGATGAGTCGAA" }, supplied), true);
  assert.equal(sequencesWereSupplied({ fasta_text: ">made_up\nATGCGTACGTTAGCATCGATCGATGCATGCATCG" }, supplied), false);
  assert.equal(sequencesWereSupplied({ query: "gefitinib" }, supplied), true, "calls without sequences are unaffected");
});
