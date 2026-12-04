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
  assert.match(controller, /from "\.\/assistant-sse\.js\?v=ra-tools-20261204-1"/);
  assert.match(controller, /parseAssistantSsePayload\(raw, kind\)/);
  assert.match(controller, /history, stream: true/);
  assert.match(controller, /body\.project_context = projectContext/);
  assert.match(controller, /appendEntry\("chat", \{/);
  assert.match(controller, /provider_response: true/);
  assert.match(controller, /renderToolActivity\(li, message\.payload\.tool_activity\)/);
  assert.doesNotMatch(controller, /let displayed = raw/);
  assert.doesNotMatch(controller, /displayed = .*\? .* : raw/);
});

test("SSE reader normalizes CRLF and flushes a final unterminated frame", () => {
  assert.match(controller, /replace\(\/\\r\\n\/g, "\\n"\)/);
  assert.match(controller, /decoder\.decode\(\)/);
});


test("Research Assistant page and stream modules bypass stale browser and edge caches", () => {
  assert.match(researchPage, /js\/research-assistant\.js\?v=ra-tools-20261204-1/);
  assert.match(controller, /from "\.\/provider-status\.js\?v=ra-tools-20261204-1"/);
  for (const asset of [
    "/research-assistant.html",
    "/js/research-assistant.js",
    "/js/assistant-sse.js",
    "/js/provider-status.js"
  ]) {
    assert.ok(headers.includes(asset + "\n  Cache-Control: no-store"), asset + " must be no-store");
  }
});

test("Research Assistant explains executable chat tools and page-only approval gates", () => {
  assert.match(researchPage, /What chat can actually do/);
  assert.match(researchPage, /DNA\/protein FASTA validation and profiling/);
  assert.match(researchPage, /does not submit a Galaxy job/);
  assert.match(researchPage, /16s\.html/);
  assert.match(researchPage, /microbiome\.html/);
  assert.match(researchPage, /protein\.html/);
  assert.match(researchPage, /phylo\.html/);
  assert.match(researchPage, /stored file bytes are not silently sent to the model/);
});
