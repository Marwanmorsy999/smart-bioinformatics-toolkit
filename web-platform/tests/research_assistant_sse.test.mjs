import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { parseAssistantSsePayload } from "../public/js/assistant-sse.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const controller = read("../public/js/research-assistant.js");
const researchPage = read("../public/research-assistant.html");
const headers = read("../public/_headers");

test("extracts only choices[0].delta.content from OpenAI-compatible chunks", () => {
  const frame = JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content: "Hey" }, finish_reason: null }]
  });
  assert.deepEqual(parseAssistantSsePayload(frame), { type: "text", text: "Hey" });
});

test("ignores role-only and empty delta chunks", () => {
  assert.deepEqual(
    parseAssistantSsePayload(JSON.stringify({ choices: [{ delta: { role: "assistant", content: "" } }] })),
    { type: "ignore" }
  );
  assert.deepEqual(
    parseAssistantSsePayload(JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })),
    { type: "ignore" }
  );
});

test("ignores usage-only chunks but exposes safe provider metadata", () => {
  assert.deepEqual(
    parseAssistantSsePayload(JSON.stringify({ usage: { prompt_tokens: 5752, completion_tokens: 15 } })),
    { type: "ignore" }
  );
  assert.deepEqual(
    parseAssistantSsePayload(JSON.stringify({
      provider: "ninerouter", model: "qwen/qwen3.8-27b",
      evidence_status: "unverified", generated: true, api_key: "must-not-escape"
    }), "meta"),
    { type: "meta", meta: {
      provider: "ninerouter", model: "qwen/qwen3.8-27b",
      evidence_status: "unverified", generated: true
    } }
  );
});

test("exposes a bounded Worker tool outcome without raw provider fields", () => {
  assert.deepEqual(
    parseAssistantSsePayload(JSON.stringify({
      tool_id: "sequence-stats.profile", status: "ok", execution_location: "worker",
      result_card: { summary: "2 records profiled" },
      evidence: { raw_sequence: "MUST_NOT_ESCAPE" }, owner: "MUST_NOT_ESCAPE"
    }), "tool"),
    { type: "tool", tool: {
      tool_id: "sequence-stats.profile", status: "ok", execution_location: "worker",
      summary: "2 records profiled", error: ""
    } }
  );
  assert.deepEqual(
    parseAssistantSsePayload(JSON.stringify({
      tool_id: "protein.validate", status: "error", error: { message: "Invalid protein FASTA" },
      raw_provider_body: "MUST_NOT_ESCAPE"
    }), "tool"),
    { type: "tool", tool: {
      tool_id: "protein.validate", status: "error", execution_location: "unreported",
      summary: "", error: "Invalid protein FASTA"
    } }
  );
});

test("SSE tool events retain safe scientific chart values and discard untrusted fields", () => {
  const parsed = parseAssistantSsePayload(JSON.stringify({
    tool_id: "microbiome.get_result", status: "ok", execution_location: "worker",
    result_card: { visualization: {
      kind: "microbiome_result", title: "Ordination",
      metrics: [{ label: "Samples", value: 2, unit: "samples" }],
      charts: [{ type: "scatter", title: "PCoA", data: [{ label: "S1", x: -0.2, y: 0.1 }] }],
      private_ref: "must-not-escape"
    } },
    owner: "must-not-escape"
  }), "tool");
  assert.equal(parsed.tool.visualization.kind, "microbiome_result");
  assert.equal(parsed.tool.visualization.charts[0].data[0].x, -0.2);
  assert.equal(JSON.stringify(parsed).includes("must-not-escape"), false);
  const rejected = parseAssistantSsePayload(JSON.stringify({
    tool_id: "sequence-stats.profile", status: "ok",
    result_card: { visualization: { kind: "sequence_profile", charts: [
      { type: "bar", title: "Unsafe", data: [{ label: "record", value: "url(javascript:bad)" }] }
    ] } }
  }), "tool");
  assert.equal(rejected.tool.visualization, undefined);
});

test("SSE retains safe NCBI 16S BLAST hits and taxonomy limitations in the result card", () => {
  const parsed = parseAssistantSsePayload(JSON.stringify({
    tool_id: "microbiome-16s.taxonomy",
    status: "ok",
    execution_location: "worker",
    result_card: {
      kind: "taxonomy_verdicts",
      title: "NCBI 16S BLAST evidence and taxonomy screening",
      tool_id: "microbiome-16s.taxonomy",
      summary: "1 query screened; no lineage-based taxonomy verdict.",
      fields: {
        "Best NCBI hits": ["AB123 · Test species"],
        "Identity percent": [99.9],
        "Query coverage percent": [100]
      },
      note: "No taxonomy lineage map loaded.",
      raw_tsv: "PRIVATE_RAW_TSV",
      sequence: "PRIVATE_SEQUENCE"
    },
    raw_sequence: "PRIVATE_SEQUENCE"
  }), "tool");
  assert.equal(parsed.type, "tool");
  assert.equal(parsed.tool.result_card.kind, "taxonomy_verdicts");
  assert.deepEqual(parsed.tool.result_card.fields["Best NCBI hits"], ["AB123 · Test species"]);
  assert.deepEqual(parsed.tool.result_card.fields["Identity percent"], [99.9]);
  assert.equal(parsed.tool.result_card.note, "No taxonomy lineage map loaded.");
  assert.equal(JSON.stringify(parsed).includes("PRIVATE_RAW_TSV"), false);
  assert.equal(JSON.stringify(parsed).includes("PRIVATE_SEQUENCE"), false);
});

test("keeps [DONE] and malformed JSON out of the conversation", () => {
  assert.deepEqual(parseAssistantSsePayload("[DONE]"), { type: "done" });
  assert.deepEqual(parseAssistantSsePayload("{not valid json"), { type: "ignore" });
});

test("preserves legacy delta and reply envelopes without raw-frame fallback", () => {
  assert.deepEqual(parseAssistantSsePayload(JSON.stringify({ delta: "legacy " })), { type: "text", text: "legacy " });
  assert.deepEqual(parseAssistantSsePayload(JSON.stringify({ reply: "reply" })), { type: "text", text: "reply" });
});

test("returns a bounded sanitized error event, not its raw JSON frame", () => {
  assert.deepEqual(
    parseAssistantSsePayload(JSON.stringify({ error: "Provider is unavailable" }), "error"),
    { type: "error", message: "Provider is unavailable" }
  );
  const unsafe = parseAssistantSsePayload(JSON.stringify({ error: "A\nB" }), "error");
  assert.equal(unsafe.type, "error");
  assert.equal(unsafe.message.includes("\n"), false);
  assert.ok(unsafe.message.length <= 300);
});

test("controller uses the parser, sends context/history and persists actual model turns", () => {
  assert.match(controller, /from "\.\/assistant-sse\.js\?v=assistant-16s-blast-results-20261221-1"/);
  assert.match(controller, /queryLengthsFromFasta/);
  assert.match(controller, /query_lengths:\\n/);
  assert.match(controller, /parseAssistantSsePayload\(raw, kind\)/);
  assert.match(controller, /history, stream: true/);
  assert.match(controller, /body\.project_context = projectContext/);
  assert.match(controller, /appendEntry\("chat", \{/);
  assert.match(controller, /provider_response: true/);
  assert.match(controller, /tool_activity: toolActivity/);
  assert.doesNotMatch(controller, /\\btool_activity\\s*[,}]/);
  assert.match(controller, /renderToolActivity\(li, message\.payload\.tool_activity\)/);
  assert.doesNotMatch(controller, /let displayed = raw/);
  assert.doesNotMatch(controller, /displayed = .*\? .* : raw/);
});

test("SSE reader normalizes CRLF and flushes a final unterminated frame", () => {
  assert.match(controller, /replace\(\/\\r\\n\/g, "\\n"\)/);
  assert.match(controller, /decoder\.decode\(\)/);
});


test("Research Assistant page and module graph use versioned URLs to reject stale browser code", () => {
  assert.match(researchPage, /js\/research-assistant\.js\?v=assistant-chat-phylo-run-20261221-1/);
  assert.match(controller, /from "\.\/provider-status\.js\?v=ra-tools-20261204-1"/);
  assert.match(controller, /from "\.\/assistant-sse\.js\?v=assistant-16s-blast-results-20261221-1"/);
});

test("Research Assistant separates local chat tools from public workflow pages", () => {
  assert.match(researchPage, /Connected bioinformatics toolkit/);
  assert.match(researchPage, /DNA FASTA validation and statistics/);
  assert.match(researchPage, /available as public tools/);
  assert.match(researchPage, /16s\.html/);
  assert.match(researchPage, /microbiome\.html/);
  assert.match(researchPage, /protein\.html/);
  assert.match(researchPage, /phylo\.html/);
  assert.match(researchPage, /raw sequence is withheld from the AI model/);
});


test("assistant frontend uses safe Markdown rendering and multiple file attachment support", () => {
  const markdown = read("../public/js/assistant-markdown.js");
  const attachments = read("../public/js/assistant-attachments.js");
  assert.match(controller, /renderAssistantMarkdown\(textNode, textNode\.dataset\.markdown\)/);
  assert.match(controller, /body\.image_attachments = images/);
  assert.match(controller, /queueAssistantFiles\(event\.dataTransfer\?\.files\)/);
  assert.match(researchPage, /id="ra-attachment-list"/);
  assert.match(researchPage, /type="file" accept="\*\/\*" multiple/);
  assert.match(markdown, /createTextNode/);
  assert.doesNotMatch(markdown, /innerHTML/);
  assert.match(attachments, /"image\/png"/);
  assert.match(attachments, /"docx", "xlsx", "pptx"/);
  assert.match(attachments, /local_private_data/);
  assert.match(attachments, /application\/pdf/);
});


test("Research Assistant exposes an explicit, disclosure-first 16S workflow action with status and results follow-up", () => {
  const controller = read("../public/js/research-assistant.js");
  const page = read("../public/research-assistant.html");
  const css = read("../public/css/research-assistant.css");
  const route = read("../functions/api/assistant/workflows/16s/run.js");
  assert.match(controller, /Send FASTA to NCBI & run BLASTN/);
  assert.match(controller, /sends the exact FASTA sequence to NCBI BLASTN/);
  assert.match(controller, /confirm_external_transfer: true/);
  assert.match(controller, /api\/assistant\/workflows\/16s\/run/);
  assert.match(controller, /api\/blast\/status/);
  assert.match(controller, /api\/blast\/results/);
  assert.match(controller, /microbiome-16s\.taxonomy/);
  assert.match(controller, /Do not click submit again until you check/);
  assert.match(page, /assistant-chat-phylo-run-20261221-1/);
  assert.match(css, /ra-direct-workflow/);
  assert.match(route, /issueBlastConsent/);
  assert.match(route, /handleSubmit\(submitRequest/);
  assert.match(route, /confirm_external_transfer !== true/);
  assert.doesNotMatch(route, /jsonResponse\(\{[^}]*consent_token/);
});


test("Research Assistant starts Galaxy phylogenetics only from the explicit disclosed in-chat action", () => {
  const controller = read("../public/js/research-assistant.js");
  const page = read("../public/research-assistant.html");
  const helper = read("../public/js/assistant-phylo-workflow.js");
  const tools = read("../functions/api/assistant/tools.js");
  assert.match(controller, /Send FASTA to Galaxy & run MAFFT \+ IQ-TREE/);
  assert.match(controller, /Nothing leaves this browser until you click the action below/);
  assert.match(controller, /Galaxy Europe for MAFFT multiple-sequence alignment and IQ-TREE inference/);
  assert.match(controller, /submitPhyloChatWorkflow/);
  assert.match(controller, /advancePhyloChatWorkflow/);
  assert.match(controller, /resume_submission_unknown/);
  assert.match(controller, /Do not click Run again/);
  assert.match(page, /assistant-chat-phylo-run-20261221-1/);
  assert.ok(controller.includes("assistant-phylo-workflow.js?v=assistant-chat-phylo-run-20261221-1"));
  assert.match(helper, /approved: true/);
  assert.match(helper, /consent_granted: true/);
  assert.match(helper, /resume_provider_job_id/);
  assert.match(helper, /resume_iqtree_provider_job_id/);
  assert.ok(helper.includes('"/api/ai/workflows/phylo/tool?job_id="'));
  assert.match(tools, /Send FASTA to Galaxy & run MAFFT \+ IQ-TREE/);
  assert.match(tools, /No sequence has been sent/);
});
