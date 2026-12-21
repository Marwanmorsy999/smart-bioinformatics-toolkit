import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createAdapter, SYSTEM_GUARD } from "../providers/ninerouter/index.js";
import { AVAILABILITY, DISCOVERY_MODE, JOB_STATUS, OPERATIONS } from "../providers/common/contract.js";
import { ZERO_COST_ENV } from "./helpers/zero-cost-env.mjs";

const FIXTURES = new URL("./fixtures/providers/ninerouter/", import.meta.url);
function read(name) {
  return readFileSync(new URL(name, FIXTURES), "utf8");
}
function fixture(name) {
  return JSON.parse(read(name));
}
const models = fixture("mock-models.json");
const chat = fixture("mock-chat.json");
const plan = fixture("mock-plan.json");
const stream = read("mock-stream.txt");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
function sse(text) {
  return new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}
function env(overrides = {}) {
  return {
    NINEROUTER_ENABLED: "true",
    NINEROUTER_BASE_URL: "https://router.example.invalid/v1",
    NINEROUTER_API_KEY: "mock-key-not-a-real-secret",
    // Strict zero-cost gate (offline synthesis; no inference).
    NINEROUTER_ZERO_COST_VERIFIED: ZERO_COST_ENV.NINEROUTER_ZERO_COST_VERIFIED,
    NINEROUTER_ZERO_COST_POLICY: ZERO_COST_ENV.NINEROUTER_ZERO_COST_POLICY,
    NINEROUTER_TIMEOUT: "5",
    ...overrides,
    // Server-selected model is exactly `auto` for the zero-cost gate.
    NINEROUTER_MODEL: "auto"
  };
}
function noSleep() { return async () => {}; }
function mockFetch(calls, overrides = {}) {
  return async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body });
    if (url.includes("/v1/models")) return json(models);
    if (url.includes("/v1/chat/completions")) {
      if (overrides.stream) return sse(stream);
      const body = JSON.parse(init.body);
      if (body.response_format?.type === "json_object") return json(overrides.planResponse ?? plan);
      return json(chat);
    }
    return json({ error: { message: "mock not found", code: "not_found" } }, 404);
  };
}

test("9Router discovers models live and maps them to executable tools", async () => {
  const calls = [];
  const adapter = createAdapter(env());
  const caps = await adapter.getCapabilities({ fetch: mockFetch(calls), sleep: noSleep() });
  assert.deepEqual(caps.tools.map((tool) => tool.id), models.data.map((model) => model.id));
  assert.equal(caps.discovery_mode, DISCOVERY_MODE.LIVE);
  assert.equal(caps.availability, AVAILABILITY.AVAILABLE);
  for (const tool of caps.tools) {
    assert.equal(tool.available, true);
    assert.equal(tool.executable, true);
    assert.ok(tool.source.includes("/v1/models"));
  }
  const health = await adapter.healthCheck({ fetch: mockFetch(calls), sleep: noSleep() });
  assert.equal(health.ok, true);
  assert.equal(health.status, AVAILABILITY.AVAILABLE);
  assert.equal(health.selected_model, "auto");
});

test("9Router chat goes through submitJob, carries the guard and reports token usage", async () => {
  const calls = [];
  const adapter = createAdapter(env());
  const result = await adapter.submitJob({ operation: OPERATIONS.CHAT, message: "Plan a QC step" }, { fetch: mockFetch(calls), sleep: noSleep() });
  assert.equal(result.status, JOB_STATUS.SUCCEEDED);
  assert.equal(result.output.text, chat.choices[0].message.content);
  assert.equal(result.output.finish_reason, chat.choices[0].finish_reason);
  assert.equal(result.output.usage.input_tokens, chat.usage.prompt_tokens);
  assert.equal(result.output.usage.output_tokens, chat.usage.completion_tokens);
  assert.equal(result.output.usage.total_tokens, chat.usage.total_tokens);
  const requestBody = JSON.parse(calls.find((call) => call.method === "POST").body);
  assert.equal(requestBody.model, "auto");
  const systemText = requestBody.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
  assert.match(systemText, /MUST NOT generate/i);
  assert.match(systemText, /citations/i);
  assert.equal(SYSTEM_GUARD.includes("127.0.0.1"), false);
  const usage = await adapter.getUsage({ fetch: mockFetch(calls), sleep: noSleep() });
  assert.equal(usage.ok, true);
  assert.equal(usage.usage.requests, 1);
  assert.equal(usage.usage.total_tokens, chat.usage.total_tokens);
});

test("9Router plan uses JSON mode and structured output via submitJob", async () => {
  const calls = [];
  const adapter = createAdapter(env());
  const result = await adapter.submitJob({
    operation: OPERATIONS.PLAN,
    message: "Return a two-step plan",
    json_schema: { type: "object" }
  }, { fetch: mockFetch(calls), sleep: noSleep() });
  assert.equal(result.status, JOB_STATUS.SUCCEEDED);
  assert.deepEqual(result.output.structured, JSON.parse(plan.choices[0].message.content));
  const requestBody = JSON.parse(calls.find((call) => call.method === "POST").body);
  assert.deepEqual(requestBody.response_format, { type: "json_object" });
});

test("9Router malformed PLAN completion returns safe output diagnostics without raw model text", async () => {
  const calls = [];
  const malformedPlan = {
    ...plan,
    choices: [{
      ...plan.choices[0],
      message: { ...plan.choices[0].message, content: "partial-json-that-must-not-leak" },
      finish_reason: "length"
    }],
    usage: { prompt_tokens: 1900, completion_tokens: 2048, total_tokens: 3948 }
  };
  const adapter = createAdapter(env());
  const result = await adapter.submitJob({
    operation: OPERATIONS.PLAN, message: "Return a structured plan", json_schema: { type: "object" }
  }, { fetch: mockFetch(calls, { planResponse: malformedPlan }), sleep: noSleep() });

  assert.equal(result.status, JOB_STATUS.FAILED);
  assert.equal(result.error.code, "invalid_structured_output");
  assert.equal(result.error.status, 502);
  assert.deepEqual(result.error.structured_output, {
    finish_reason: "length",
    text_length: "partial-json-that-must-not-leak".length,
    tool_calls_count: 0,
    output_tokens: 2048,
    total_tokens: 3948,
    refusal_present: false
  });
  assert.equal(JSON.stringify(result).includes("partial-json-that-must-not-leak"), false);
});

test("9Router empty PLAN completion fails closed with bounded diagnostics", async () => {
  const calls = [];
  const emptyPlan = {
    ...plan,
    choices: [{
      index: 0,
      message: { role: "assistant", content: null, refusal: "The model declined the request." },
      finish_reason: "stop"
    }],
    usage: { prompt_tokens: 321, completion_tokens: 0, total_tokens: 321 }
  };
  const adapter = createAdapter(env());
  const result = await adapter.submitJob({
    operation: OPERATIONS.PLAN,
    message: "Return a structured plan",
    json_schema: { type: "object" }
  }, { fetch: mockFetch(calls, { planResponse: emptyPlan }), sleep: noSleep() });

  assert.equal(result.status, JOB_STATUS.FAILED,
    "An empty PLAN completion must never be marked as a successful provider job.");
  assert.equal(result.error.code, "invalid_structured_output");
  assert.equal(result.error.status, 502);
  assert.deepEqual(result.error.structured_output, {
    finish_reason: "stop",
    text_length: 0,
    tool_calls_count: 0,
    output_tokens: 0,
    total_tokens: 321,
    refusal_present: true
  });
  assert.equal(JSON.stringify(result).includes("The model declined the request."), false,
    "Provider refusal text must not be copied into diagnostics.");
  assert.equal(calls.filter((call) => call.method === "POST").length, 1);
});

test("9Router SSE streaming accumulates text and captures usage", async () => {
  const calls = [];
  const adapter = createAdapter(env());
  const result = await adapter.submitJob({ operation: OPERATIONS.CHAT_STREAM, message: "stream a plan" }, {
    fetch: mockFetch(calls, { stream: true }), sleep: noSleep()
  });
  assert.equal(result.status, JOB_STATUS.SUCCEEDED);
  assert.equal(result.output.text, "Mock streamed reasoning.");
  assert.equal(result.output.finish_reason, "stop");
  assert.equal(result.output.usage.total_tokens, 10);
});

test("9Router has no loopback fallback and validates requests", async () => {
  const source = readFileSync(new URL("../providers/ninerouter/index.js", import.meta.url), "utf8");
  assert.equal(source.includes("127.0.0.1"), false);
  assert.equal(source.includes("localhost"), false);
  const calls = [];
  const adapter = createAdapter({ NINEROUTER_ENABLED: "true", NINEROUTER_API_KEY: "mock-key" });
  const health = await adapter.healthCheck({ fetch: mockFetch(calls), sleep: noSleep() });
  assert.equal(health.status, AVAILABILITY.UNAVAILABLE, "missing NINEROUTER_BASE_URL must not fall back to a local endpoint");
  assert.equal(calls.length, 0);
  const valid = adapter.validateRequest(OPERATIONS.CHAT, { message: "hi", model: "m" });
  assert.equal(valid.valid, true);
  assert.equal(valid.normalized.message, "hi");
  assert.equal(adapter.validateRequest(OPERATIONS.CHAT, {}).error, "message_required");
  assert.equal(adapter.validateRequest("teleport", { message: "hi" }).error, "operation_not_supported");
});

test("9Router polling methods accept request objects with provider_job_id alias and reject malformed ids", async () => {
  const calls = [];
  const adapter = createAdapter(env());
  const submitted = await adapter.submitJob({ operation: OPERATIONS.CHAT, message: "hi" }, { fetch: mockFetch(calls), sleep: noSleep() });
  const jobId = submitted.provider_job_id;
  const status = await adapter.getJobStatus({ provider_job_id: jobId }, { fetch: mockFetch(calls) });
  assert.equal(status.status, JOB_STATUS.SUCCEEDED);
  assert.equal(status.output.text, chat.choices[0].message.content);
  assert.equal((await adapter.cancelJob({ provider_job_id: jobId })).provider_job_id, jobId);
  assert.equal((await adapter.getArtifacts({ provider_job_id: jobId })).provider_job_id, jobId);
  assert.equal((await adapter.getUsage({ provider_job_id: jobId })).provider_job_id, jobId);
  assert.equal(adapter.validateRequest(OPERATIONS.JOB_STATUS, { job_id: "../oops" }).error, "malformed_job_id");
  assert.equal(adapter.validateRequest(OPERATIONS.JOB_STATUS, {}).error, "job_id_required");
});

// ------------------------------- M7.23 bounded server-controlled max_tokens

test("9Router uses separate bounded server output caps for chat, plan and stream", async () => {
  const calls = [];
  const adapter = createAdapter(env()); // chat/stream 2048; plan 4096
  await adapter.submitJob({ operation: OPERATIONS.CHAT, message: "hi" }, { fetch: mockFetch(calls), sleep: noSleep() });
  await adapter.submitJob({ operation: OPERATIONS.PLAN, message: "plan", json_schema: { type: "object" } }, { fetch: mockFetch(calls), sleep: noSleep() });
  await adapter.submitJob({ operation: OPERATIONS.CHAT_STREAM, message: "stream" }, { fetch: mockFetch(calls, { stream: true }), sleep: noSleep() });
  const bodies = calls.filter((call) => call.method === "POST").map((call) => JSON.parse(call.body));
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies.map((body) => body.max_tokens), [2048, 4096, 2048]);
  for (const body of bodies) {
    assert.equal(typeof body.max_tokens, "number", "max_tokens must always be set");
    assert.ok(Number.isInteger(body.max_tokens), "max_tokens must be an integer");
    assert.ok(body.max_tokens >= 1 && body.max_tokens <= 32000);
  }
});

test("9Router clamps the server-only PLAN token cap and ignores request-supplied caps", async () => {
  async function planTokens(raw, extra = {}) {
    const calls = [];
    const adapter = createAdapter(env(raw === undefined ? {} : { NINEROUTER_PLAN_MAX_TOKENS: raw }));
    await adapter.submitJob({
      operation: OPERATIONS.PLAN, message: "plan", json_schema: { type: "object" },
      max_tokens: 1, plan_max_tokens: 2, ...extra
    }, { fetch: mockFetch(calls), sleep: noSleep() });
    return JSON.parse(calls.find((call) => call.method === "POST").body).max_tokens;
  }
  assert.equal(await planTokens(undefined), 4096);
  assert.equal(await planTokens("8192"), 8192);
  assert.equal(await planTokens("50000"), 32000);
  assert.equal(await planTokens("0"), 1);
  assert.equal(await planTokens("not-a-number"), 4096);
  assert.equal(await planTokens(undefined, { params: { max_tokens: 999999 } }), 4096);
});

test("9Router clamps NINEROUTER_MAX_TOKENS to [1,32000]; non-numeric falls back to default", async () => {
  async function maxTokensFor(raw) {
    const calls = [];
    const adapter = createAdapter(env(raw === undefined ? {} : { NINEROUTER_MAX_TOKENS: raw }));
    await adapter.submitJob({ operation: OPERATIONS.CHAT, message: "hi" }, { fetch: mockFetch(calls), sleep: noSleep() });
    return JSON.parse(calls.find((call) => call.method === "POST").body).max_tokens;
  }
  assert.equal(await maxTokensFor("100"), 100);
  assert.equal(await maxTokensFor(100), 100);
  assert.equal(await maxTokensFor("0"), 1, "clamped to minimum 1");
  assert.equal(await maxTokensFor("-50"), 1, "clamped to minimum 1");
  assert.equal(await maxTokensFor("999999"), 32000, "clamped to maximum 32000");
  assert.equal(await maxTokensFor("999999999999"), 32000);
  assert.equal(await maxTokensFor("not-a-number"), 2048, "non-numeric falls back to default");
  assert.equal(await maxTokensFor(""), 2048, "empty string falls back to default");
  assert.equal(await maxTokensFor(undefined), 2048, "unset falls back to default");
  assert.equal(await maxTokensFor("100.9"), 100, "non-integer numeric is truncated to integer");
});

test("9Router max_tokens is NOT readable from the request or browser body", async () => {
  const calls = [];
  const adapter = createAdapter(env({ NINEROUTER_MAX_TOKENS: "777" }));
  await adapter.submitJob({
    operation: OPERATIONS.CHAT, message: "hi",
    max_tokens: 999999, maxTokens: 999999, params: { max_tokens: 999999 }, inputs: { max_tokens: 999999 }
  }, { fetch: mockFetch(calls), sleep: noSleep() });
  const body = JSON.parse(calls.find((call) => call.method === "POST").body);
  assert.equal(body.max_tokens, 777, "server env wins; request cannot raise max_tokens");
  // not in validateRequest pick list
  const checked = adapter.validateRequest(OPERATIONS.CHAT, { message: "hi", max_tokens: 999999 });
  assert.equal(checked.valid, true);
  assert.equal(Object.hasOwn(checked.normalized, "max_tokens"), false, "max_tokens is not normalized from request");
  assert.equal(checked.normalized.max_tokens, undefined);
});

test("9Router config() exposes no key/URL and no max_tokens secret; no loopback", () => {
  const adapter = createAdapter(env({ NINEROUTER_MAX_TOKENS: "123" }));
  const config = adapter.config();
  const serialized = JSON.stringify(config);
  assert.equal(serialized.includes("mock-key-not-a-real-secret"), false, "no API key in config()");
  assert.equal(serialized.includes("router.example.invalid"), false, "no base URL in config()");
  assert.equal(/api[_-]?key|authorization|bearer|NINEROUTER_API_KEY/i.test(serialized), false);
  assert.equal(Object.hasOwn(config, "max_tokens"), false);
  const source = readFileSync(new URL("../providers/ninerouter/index.js", import.meta.url), "utf8");
  assert.equal(source.includes("127.0.0.1"), false, "no loopback default endpoint");
  assert.equal(source.includes("localhost"), false, "no loopback default endpoint");
  // No console output of secrets.
  assert.equal(/console\.(log|info|debug|warn|error)/.test(source), false);
});


test("9Router chat preserves bounded image parts as multimodal user content", async () => {
  const calls = [];
  const adapter = createAdapter(env());
  const imageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcYoAAAAASUVORK5CYII=";
  await adapter.chat({
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "Describe this microscopy image." },
        { type: "image_url", image_url: { url: imageUrl, detail: "auto" } }
      ]
    }]
  }, { fetch: mockFetch(calls), sleep: noSleep() });
  const body = JSON.parse(calls.find((call) => call.method === "POST").body);
  const user = body.messages.find((item) => item.role === "user");
  assert.deepEqual(user.content, [
    { type: "text", text: "Describe this microscopy image." },
    { type: "image_url", image_url: { url: imageUrl, detail: "auto" } }
  ]);
});

test("9Router rejects remote image URLs, invalid image signatures and arrays on system messages", async () => {
  const adapter = createAdapter(env());
  const calls = [];
  await assert.rejects(adapter.chat({
    messages: [{ role: "user", content: [
      { type: "text", text: "Describe this image." },
      { type: "image_url", image_url: { url: "https://example.test/image.png", detail: "auto" } }
    ] }]
  }, { fetch: mockFetch(calls), sleep: noSleep() }), (error) => error.code === "invalid_image_content");
  assert.equal(calls.length, 0);
  await assert.rejects(adapter.chat({
    messages: [{ role: "user", content: [
      { type: "image_url", image_url: { url: "data:image/png;base64,SGVsbG8=", detail: "auto" } }
    ] }]
  }, { fetch: mockFetch(calls), sleep: noSleep() }), (error) => error.code === "invalid_image_content");
  await assert.rejects(adapter.chat({
    messages: [{ role: "system", content: [
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcYoAAAAASUVORK5CYII=", detail: "auto" } }
    ] }]
  }, { fetch: mockFetch(calls), sleep: noSleep() }), (error) => error.code === "invalid_message_content");
  assert.equal(calls.length, 0);
});
