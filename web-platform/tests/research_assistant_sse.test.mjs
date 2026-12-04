import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { parseAssistantSsePayload } from "../public/js/assistant-sse.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const controller = read("../public/js/research-assistant.js");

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

test("ignores usage-only chunks and provider metadata", () => {
  assert.deepEqual(
    parseAssistantSsePayload(JSON.stringify({ usage: { prompt_tokens: 5752, completion_tokens: 15 } })),
    { type: "ignore" }
  );
  assert.deepEqual(
    parseAssistantSsePayload(JSON.stringify({ provider: "ninerouter", model: "qwen/qwen3.8-27b" }), "meta"),
    { type: "ignore" }
  );
  assert.deepEqual(
    parseAssistantSsePayload(JSON.stringify({ tool: "sequence-stats.validate" }), "tool"),
    { type: "ignore" }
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

test("controller uses the parser and never displays unknown raw JSON frames", () => {
  assert.match(controller, /from "\.\/assistant-sse\.js"/);
  assert.match(controller, /parseAssistantSsePayload\(raw, kind\)/);
  assert.doesNotMatch(controller, /let displayed = raw/);
  assert.doesNotMatch(controller, /displayed = .*\? .* : raw/);
});

test("SSE reader normalizes CRLF and flushes a final unterminated frame", () => {
  assert.match(controller, /replace\(\/\\r\\n\/g, "\\n"\)/);
  assert.match(controller, /decoder\.decode\(\)/);
});
