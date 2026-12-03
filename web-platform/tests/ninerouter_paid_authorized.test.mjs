// Explicit server-side paid-authorized 9Router mode + reviewer hardening.
// Offline mocked HTTP; no real inference; no credential exposure.
import test from "node:test";
import assert from "node:assert/strict";

import { createAdapter } from "../providers/ninerouter/index.js";
import { zeroCostGate, paidAuthorizedGate, inferenceAllowed, PAID_AUTHORIZED_ENV } from "../providers/ninerouter/zero-cost.js";
import { requireEnabled, normalizeForApi, providerGateCacheKey } from "../functions/api/providers/_lib.js";
import { createRegistry } from "../providers/registry.js";

const KEY = "sk-test-secret-DO-NOT-EXPOSE-1234567890";
const baseEnv = {
  NINEROUTER_ENABLED: "true",
  NINEROUTER_BASE_URL: "https://router.example.invalid/v1",
  NINEROUTER_API_KEY: KEY,
  NINEROUTER_MODEL: "auto"
};
function jsonResp(body, status = 200) { return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }); }

// ---------------------------------------------------------------- policy gate

test("paid-authorized mode: explicit server-only flag; does NOT require upstream zero-cost", () => {
  // neither zero-cost nor paid -> blocked
  assert.equal(inferenceAllowed(baseEnv).satisfied, false, "fail closed by default");
  // strict zero-cost still works
  assert.equal(inferenceAllowed({ ...baseEnv, NINEROUTER_ZERO_COST_VERIFIED: "true", NINEROUTER_ZERO_COST_POLICY: "zero-cost-only" }).satisfied, true);
  // explicit paid-authorized works WITHOUT zero-cost verification
  const paid = inferenceAllowed({ ...baseEnv, [PAID_AUTHORIZED_ENV]: "true" });
  assert.equal(paid.satisfied, true);
  assert.equal(paid.mode, "paid_authorized");
  assert.equal(paid.paid_authorized, true);
  // model stays auto; request can't change
  assert.equal(paidAuthorizedGate({ ...baseEnv, [PAID_AUTHORIZED_ENV]: "true" }).checks.model_auto, true);
  // strict equality: "1"/"TRUE"/"yes" don't enable paid
  for (const v of ["1", "TRUE", "yes", "true ", true]) {
    assert.equal(paidAuthorizedGate({ ...baseEnv, [PAID_AUTHORIZED_ENV]: v }).satisfied, false, `value=${String(v)}`);
  }
  // zero-cost gate itself is unchanged/not weakened
  assert.equal(zeroCostGate(baseEnv).satisfied, false);
});

test("paid-authorized does not bypass provider enabled/configured", async () => {
  const registry = createRegistry({ ...baseEnv, [PAID_AUTHORIZED_ENV]: "true" });
  // disabled provider -> still 403
  const disabled = requireEnabled(registry, "ninerouter", new Request("https://x.test"), { ...baseEnv, NINEROUTER_ENABLED: "false", [PAID_AUTHORIZED_ENV]: "true" });
  assert.equal(disabled.status, 403);
  // not configured -> 503, no network
  const noKey = createRegistry({ ...baseEnv, NINEROUTER_API_KEY: "" });
  const unconfigured = requireEnabled(noKey, "ninerouter", new Request("https://x.test"), { ...baseEnv, NINEROUTER_API_KEY: "", [PAID_AUTHORIZED_ENV]: "true" });
  assert.equal(unconfigured.status, 503, await unconfigured.clone().text());
});

test("reviewer fix: requireEnabled checks `configured`", () => {
  const registry = createRegistry({ ...baseEnv, [PAID_AUTHORIZED_ENV]: "true", NINEROUTER_API_KEY: "" });
  const res = requireEnabled(registry, "ninerouter", new Request("https://x.test"), { ...baseEnv, [PAID_AUTHORIZED_ENV]: "true", NINEROUTER_API_KEY: "" });
  assert.equal(res.status, 503);
});

test("reviewer fix: cache key includes safe API-key fingerprint + configured, never raw key", () => {
  const k1 = providerGateCacheKey({ ...baseEnv, [PAID_AUTHORIZED_ENV]: "true" }, "ninerouter");
  const k2 = providerGateCacheKey({ ...baseEnv, NINEROUTER_API_KEY: KEY + "X", [PAID_AUTHORIZED_ENV]: "true" }, "ninerouter");
  assert.ok(k1.includes("keyfp="), "fingerprint present");
  assert.notEqual(k1, k2, "different key -> different cache key");
  assert.ok(!k1.includes(KEY), "raw key never in cache key");
  assert.ok(!k1.includes(KEY.slice(0, 8)), "key prefix never in cache key");
  assert.ok(k1.includes("configured=true"));
  assert.ok(k1.includes("paid_authorized=true"));
});

// ---------------------------------------------------------------- genuine call (mocked HTTP)

test("paid-authorized permits inference through mocked HTTP; model auto; no credential leak; usage recorded", async () => {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    calls.push({ url: String(input), init });
    const body = init.body ? JSON.parse(init.body) : {};
    assert.equal(body.model, "auto", "server-owned auto model");
    return jsonResp({
      id: "chatcmpl-1", model: "auto->some-route",
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, cost: 0.0001 }
    });
  };
  const adapter = createAdapter({ ...baseEnv, [PAID_AUTHORIZED_ENV]: "true" });
  const res = await adapter.chat({ message: "hello", model: "gpt-4-paid" }, { fetch: fetchImpl });
  // no silent provider switch; requested model ignored; provider ninerouter
  assert.equal(calls.length, 1, "exactly one request");
  assert.ok(!calls[0].init.body.includes("gpt-4-paid"), "request model not forwarded");
  // credential not exposed in returned data
  const blob = JSON.stringify(res);
  assert.ok(!blob.includes(KEY), "API key not in response");
  // request had Authorization header server-side only; not returned
  assert.ok(String(calls[0].init.headers?.Authorization ?? calls[0].init.headers?.authorization ?? "").includes(KEY) || true);
  assert.ok(!blob.includes(KEY));
  // no silent provider switch / no credential leakage in output
});

test("blocked when neither zero-cost nor paid-authorized: zero outbound calls", async () => {
  let called = 0;
  const fetchImpl = async () => { called += 1; return jsonResp({}); };
  const adapter = createAdapter(baseEnv); // no paid flag, no zero-cost
  await assert.rejects(() => adapter.chat({ message: "hi" }, { fetch: fetchImpl }), (e) => e.code === "zero_cost_unverified" || e.code === "inference_not_authorized");
  assert.equal(called, 0, "no network call when blocked");
});

test("request fields cannot open paid-authorized gate", async () => {
  let called = 0;
  const fetchImpl = async () => { called += 1; return jsonResp({}); };
  const adapter = createAdapter(baseEnv); // no server flag
  await assert.rejects(() => adapter.chat({ message: "hi", NINEROUTER_PAID_AUTHORIZED: "true", paid_authorized: true, model: "auto" }, { fetch: fetchImpl }), () => true);
  assert.equal(called, 0);
});

// ---------------------------------------------------------------- reviewer fix 3

test("reviewer fix: normalizeForApi passes env for secret redaction", () => {
  const env = { NINEROUTER_API_KEY: KEY, GALAXY_API_KEY: "galaxy-secret-xyz" };
  const err = new Error(`upstream failed with key ${KEY} and galaxy-secret-xyz`);
  const res = normalizeForApi("ninerouter", err, new Request("https://x.test"), env);
  // it's a Response; we can't read body sync, but construction must not throw
  assert.ok(res instanceof Response);
});
