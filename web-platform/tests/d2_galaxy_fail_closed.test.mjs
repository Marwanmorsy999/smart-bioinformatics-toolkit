// D2: Galaxy submitJob/getJobStatus + call/callFetch/ensureHistory fail closed
// when GALAXY_ENABLED !== "true" or provider is unconfigured. Zero network.
import test from "node:test";
import assert from "node:assert/strict";

import { createAdapter } from "../providers/galaxy/index.js";

const ENABLED = {
  GALAXY_ENABLED: "true",
  GALAXY_BASE_URL: "https://galaxy.example.invalid",
  GALAXY_API_KEY: "mock-key-not-a-real-secret"
};

function countingFetch(calls) {
  return async (input, init = {}) => {
    calls.push({ url: String(input), method: init.method ?? "GET" });
    return new Response(JSON.stringify({ id: "h", outputs: [], jobs: [{ id: "j", state: "ok" }] }),
      { status: 200, headers: { "Content-Type": "application/json" } });
  };
}

const SUBMIT = { operation: "submit_job", tool_id: "upload1", inputs: { file1: { filename: "a.txt", extension: "txt", content: "x" } } };

// ----------------------------------------------------------- disabled flag

test("D2: GALAXY_ENABLED !== 'true' + baseUrl + apiKey -> zero fetch on submitJob", async () => {
  const calls = [];
  const adapter = createAdapter({ ...ENABLED, GALAXY_ENABLED: "false" }, { fetch: countingFetch(calls) });
  const result = await adapter.submitJob(SUBMIT, { fetch: countingFetch(calls) });
  assert.equal(calls.length, 0, "no network when disabled");
  assert.equal(result.status, "failed", "typed failure, not thrown");
  assert.ok(result.error, "typed error present");
  assert.equal(result.provider_job_id, null);
});

test("D2: GALAXY_ENABLED !== 'true' + baseUrl + apiKey -> zero fetch on getJobStatus", async () => {
  const calls = [];
  const adapter = createAdapter({ ...ENABLED, GALAXY_ENABLED: "1" }, { fetch: countingFetch(calls) });
  const result = await adapter.getJobStatus({ job_id: "job123" }, { fetch: countingFetch(calls) });
  assert.equal(calls.length, 0);
  assert.ok(result.status === "unknown" || result.status === "failed");
  assert.ok(result.error);
});

test("D2: missing GALAXY_ENABLED entirely -> zero fetch", async () => {
  const calls = [];
  const adapter = createAdapter({ GALAXY_BASE_URL: ENABLED.GALAXY_BASE_URL, GALAXY_API_KEY: ENABLED.GALAXY_API_KEY },
    { fetch: countingFetch(calls) });
  await adapter.submitJob(SUBMIT, { fetch: countingFetch(calls) });
  await adapter.getJobStatus({ job_id: "job123" }, { fetch: countingFetch(calls) });
  assert.equal(calls.length, 0);
});

// ------------------------------------------------------- unconfigured

test("D2: enabled=true but missing baseUrl -> zero fetch", async () => {
  const calls = [];
  const adapter = createAdapter({ GALAXY_ENABLED: "true", GALAXY_API_KEY: "k" }, { fetch: countingFetch(calls) });
  const s = await adapter.submitJob(SUBMIT, { fetch: countingFetch(calls) });
  const g = await adapter.getJobStatus({ job_id: "job123" }, { fetch: countingFetch(calls) });
  assert.equal(calls.length, 0);
  assert.equal(s.status, "failed");
  assert.ok(g.error);
});

test("D2: enabled=true but missing apiKey -> zero fetch", async () => {
  const calls = [];
  const adapter = createAdapter({ GALAXY_ENABLED: "true", GALAXY_BASE_URL: ENABLED.GALAXY_BASE_URL },
    { fetch: countingFetch(calls) });
  await adapter.submitJob(SUBMIT, { fetch: countingFetch(calls) });
  await adapter.getJobStatus({ job_id: "job123" }, { fetch: countingFetch(calls) });
  assert.equal(calls.length, 0);
});

test("D2: submitJob returns typed failure, does not throw, when disabled", async () => {
  const adapter = createAdapter({ ...ENABLED, GALAXY_ENABLED: "false" }, {});
  const result = await adapter.submitJob(SUBMIT, { fetch: countingFetch([]) });
  assert.equal(result.status, "failed");
  assert.equal(typeof result.error.code, "string");
  assert.equal(result.error.retryable, false);
  // never leaks credentials
  assert.equal(JSON.stringify(result).includes("mock-key"), false);
});

// ------------------------------------------------------- call / callFetch / ensureHistory
// These are internal; exercise via public methods that route through them.

test("D2: getJobOutputs unaffected and getCapabilities empty when disabled", async () => {
  const calls = [];
  const adapter = createAdapter({ ...ENABLED, GALAXY_ENABLED: "false" }, { fetch: countingFetch(calls) });
  const outputs = await adapter.getJobOutputs({ job_id: "job123" }, { fetch: countingFetch(calls) });
  assert.equal(outputs.ok, false);
  assert.deepEqual(outputs.outputs, []);
  const caps = await adapter.getCapabilities({ fetch: countingFetch(calls) });
  assert.deepEqual(caps.tools, []);
  assert.equal(calls.length, 0, "no network when disabled");
});

// ------------------------------------------------------- existing read paths unaffected

test("D2: enabled + configured existing read paths still work", async () => {
  const calls = [];
  const adapter = createAdapter(ENABLED, { fetch: countingFetch(calls) });
  const caps = await adapter.getCapabilities({ fetch: countingFetch(calls) });
  assert.ok(Array.isArray(caps.tools));
  const status = await adapter.getJobStatus({ job_id: "job123" }, { fetch: countingFetch(calls) });
  assert.ok(status.provider_job_id);
  assert.ok(calls.length > 0, "network used when enabled + configured");
  // validateRequest unchanged
  const v = adapter.validateRequest("submit_job", { operation: "submit_job", tool_id: "x" });
  assert.equal(v.valid, true);
});
