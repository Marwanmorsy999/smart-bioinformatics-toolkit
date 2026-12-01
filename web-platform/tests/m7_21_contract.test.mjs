// M7.21 contract unit tests. Pure validator/model-parsing checks; no env, no
// network, no real provider. Test doubles below are explicitly labelled.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validateOrchestrationResponse, ORCHESTRATION_JSON_SCHEMA, TOP_LEVEL_KEYS,
  TEST_DOUBLE_LABEL
} from "../functions/api/assistant/_orchestration-contract.js";
import {
  parseStructuredOutput, classifyOrchestrationError, createOrchestrationModelClient
} from "../functions/api/assistant/_orchestration-model.js";
import {
  createModelDouble, validDoubleResponse
} from "./fixtures/m7_21_model_double.mjs";
import { createMemoryStorage } from "../providers/common/contract.js";
import { createGovernor } from "../providers/common/governor.js";

function validRaw(overrides = {}) {
  return validDoubleResponse(overrides);
}

test("contract: a fully allowlisted response is accepted and normalized", () => {
  const result = validateOrchestrationResponse(validRaw());
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.ok(result.value);
  assert.deepEqual(Object.keys(result.value).sort(), [...TOP_LEVEL_KEYS].sort());
  assert.equal(result.value.proposed_steps[0].params.sequence_type, "dna");
});

test("contract: model 'ready' is downgraded to incomplete, never executable", () => {
  const result = validateOrchestrationResponse(validRaw({ status: "ready" }));
  assert.equal(result.valid, true);
  assert.equal(result.value.status, "incomplete");
});

test("contract: non-object and array roots are rejected", () => {
  assert.equal(validateOrchestrationResponse(null).valid, false);
  assert.equal(validateOrchestrationResponse("text").valid, false);
  assert.equal(validateOrchestrationResponse([]).valid, false);
});

test("contract: unknown top-level keys are rejected, not merged", () => {
  const result = validateOrchestrationResponse(validRaw({ approved: true }));
  assert.equal(result.valid, false);
  assert.equal(result.value, null);
  assert.match(result.errors.join(" "), /invented_execution_flag|approved/);
});

test("contract: over-cap arrays and long strings are rejected", () => {
  const overCap = validateOrchestrationResponse(validRaw({
    clarifying_questions: Array.from({ length: 9 }, (_, i) => `q${i}`)
  }));
  assert.equal(overCap.valid, false);
  assert.match(overCap.errors.join(" "), /clarifying_questions/);
  const long = validateOrchestrationResponse(validRaw({ explanation: "x".repeat(2001) }));
  assert.equal(long.valid, false);
  assert.match(long.errors.join(" "), /2000 character limit/);
});

test("contract: missing required fields are rejected", () => {
  const raw = validRaw();
  delete raw.status;
  const result = validateOrchestrationResponse(raw);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(" "), /status must be a string/);
});

test("contract: nested unknown keys and non-scalar params are rejected", () => {
  const nested = validateOrchestrationResponse(validRaw({
    proposed_steps: [{ ...validRaw().proposed_steps[0], granted: true }]
  }));
  assert.equal(nested.valid, false);
  assert.match(nested.errors.join(" "), /granted is not an allowlisted field/);
  const params = validateOrchestrationResponse(validRaw({
    proposed_steps: [{ ...validRaw().proposed_steps[0], params: { nested: { a: 1 } } }]
  }));
  assert.equal(params.valid, false);
  assert.match(params.errors.join(" "), /must be a scalar/);
});

test("contract: function-typed params are rejected as non-scalar values", () => {
  const raw = validRaw({
    proposed_steps: [{
      ...validRaw().proposed_steps[0],
      params: { sequence_type: function untrusted() { return "dna"; } }
    }]
  });
  const result = validateOrchestrationResponse(raw);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(" "), /must be a scalar/);
});

test("contract: an empty data_required string is rejected (no dead allowEmpty option)", () => {
  const result = validateOrchestrationResponse(validRaw({
    proposed_steps: [{ ...validRaw().proposed_steps[0], data_required: "" }]
  }));
  assert.equal(result.valid, false);
  assert.match(result.errors.join(" "), /data_required must be non-empty/);
});

test("contract: JSON schema declares a closed object with the distilled fields", () => {
  assert.equal(ORCHESTRATION_JSON_SCHEMA.additionalProperties, false);
  assert.deepEqual(ORCHESTRATION_JSON_SCHEMA.required, [...TOP_LEVEL_KEYS]);
  assert.deepEqual(Object.keys(ORCHESTRATION_JSON_SCHEMA.properties).sort(), [...TOP_LEVEL_KEYS].sort());
});

test("offline model double: parseStructuredOutput prefers structured, then JSON text", () => {
  const double = createModelDouble();
  assert.match(double.label, /TEST DOUBLE/);
  assert.equal(double.test_double, true);
  const structured = parseStructuredOutput({
    output: { structured: validRaw(), text: "ignored" }
  });
  assert.equal(structured.ok, true);
  assert.equal(structured.source, "output.structured");
  const fromText = parseStructuredOutput({ output: { text: JSON.stringify(validRaw()) } });
  assert.equal(fromText.ok, true);
  assert.equal(fromText.source, "output.text");
});

test("offline model double: malformed text is a typed validation error", () => {
  const parsed = parseStructuredOutput({ output: { text: "{\"explanation\": " } });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.reason, "validation_error");
  assert.equal(parsed.error.status, 502);
});

test("classifyOrchestrationError mirrors assistant error semantics", () => {
  assert.equal(classifyOrchestrationError({ code: "invalid_api_key", status: 401 }).reason, "auth_failed");
  assert.equal(classifyOrchestrationError({ code: "invalid_api_key", status: 401 }).auth_ok, false);
  assert.equal(classifyOrchestrationError({ name: "TimeoutError" }).reason, "provider_timeout");
  assert.equal(classifyOrchestrationError({ code: "provider_unavailable" }).status, 503);
  assert.equal(classifyOrchestrationError({ code: "network_error" }).reason, "connection_failed");
});

test("offline model double: disabled client makes zero adapter or fetch calls", async () => {
  const double = createModelDouble({ mode: "disabled", enabled: false, configured: false });
  const env = { NINEROUTER_ENABLED: "true" };
  const client = createOrchestrationModelClient(env, {
    registry: { getProvider: () => double },
    adapterFactory: () => double,
    rateLimiter: () => null,
    auditWriter: async () => {}
  });
  const status = await client.status();
  assert.equal(status.available, false);
  assert.equal(status.reason, "no_enabled_llm_provider");
  assert.equal(status.test_double, true);
  const outcome = await client.reason({ request: new Request("https://x.test/reason"), question: "q" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.status, 503);
  assert.equal(double.calls.length, 0);
});

test("offline model double: a failed governor reservation blocks the model call", async () => {
  const double = createModelDouble();
  const client = createOrchestrationModelClient({
    NINEROUTER_ENABLED: "true",
    // Strict zero-cost gate synthesis for an offline labelled double.
    NINEROUTER_ZERO_COST_VERIFIED: "true", NINEROUTER_ZERO_COST_POLICY: "zero-cost-only", NINEROUTER_MODEL: "auto"
  }, {
    registry: { getProvider: () => double },
    adapterFactory: () => double,
    rateLimiter: () => null,
    auditWriter: async () => {},
    governorFactory: async () => {
      const governor = createGovernor({ storage: createMemoryStorage({}) });
      governor.reserve = async () => ({ ok: false, reason: "budget_unknown" });
      return governor;
    }
  });
  const outcome = await client.reason({ request: new Request("https://x.test/reason"), question: "q" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.reason, "budget_unknown");
  assert.equal(outcome.error.status, 503);
  assert.equal(double.calls.length, 0);
});

test("offline model double: exact label marker is present in metadata", () => {
  assert.equal(TEST_DOUBLE_LABEL, "TEST DOUBLE — not a real AI model; offline fixture only");
  const double = createModelDouble();
  assert.equal(double.label, TEST_DOUBLE_LABEL);
});
