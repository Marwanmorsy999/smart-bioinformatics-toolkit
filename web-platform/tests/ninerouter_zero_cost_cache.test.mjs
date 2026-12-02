// Regression: strict zero-cost gate vs provider caching / stale registry.
// OFFLINE. No inference, no network. A fetch spy records calls; an offline
// stub returns a synthetic /v1/models list ONLY to seed the cache while the
// gate is open; nothing contacts a real provider. Zero outbound calls once
// the gate closes; no stale cached `available` is ever reused.

import test from "node:test";
import assert from "node:assert/strict";

import { onRequest as providersOnRequest } from "../functions/api/providers/index.js";
import {
  getRegistry, getCachedCapabilities, getCachedHealth
} from "../functions/api/providers/_lib.js";
import { createAdapter } from "../providers/ninerouter/index.js";
import { ZERO_COST_REASON } from "../providers/ninerouter/zero-cost.js";
import { humanSession, humanHeaders } from "./helpers/human-session.js";

const ORIGIN = "https://worker.example.test";
const BASE_URL = "https://router.example.invalid/v1";
const KEY = "mock-key-not-a-real-secret";
const ZERO_COST = {
  NINEROUTER_ZERO_COST_VERIFIED: "true",
  NINEROUTER_ZERO_COST_POLICY: "zero-cost-only",
  NINEROUTER_MODEL: "auto"
};

function baseEnv(overrides = {}) {
  return {
    NINEROUTER_ENABLED: "true",
    NINEROUTER_BASE_URL: BASE_URL,
    NINEROUTER_API_KEY: KEY,
    NINEROUTER_MODEL: "auto",
    NINEROUTER_TIMEOUT: "5",
    ...overrides
  };
}

function spyFetch() {
  const calls = [];
  const fetchImpl = (url, init) => {
    const u = String(url);
    calls.push(u);
    // Offline stub (no network, no inference) used ONLY to seed cache while open.
    if (u.includes("/v1/models")) {
      return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "auto" }] }), {
        status: 200, headers: { "Content-Type": "application/json" }
      }));
    }
    throw new Error("OUTBOUND_FETCH_FORBIDDEN:" + u);
  };
  return { calls, fetchImpl };
}

// -------------------- cached gate-open -> closed on GET /api/providers -------

test("cached gate-open then closed: GET /api/providers, zero outbound, no stale available", async () => {
  const { calls, fetchImpl } = spyFetch();
  const envOpen = baseEnv({ ...ZERO_COST, FETCH_IMPL: fetchImpl });
  const envClosed = baseEnv({ FETCH_IMPL: fetchImpl }); // gate now closed

  // Seed registry + caches while the gate is OPEN (offline stub; no network).
  const registryOpen = getRegistry(envOpen, { fetch: fetchImpl });
  await getCachedCapabilities(registryOpen, "ninerouter", envOpen);
  await getCachedHealth(registryOpen.getProvider("ninerouter"), "ninerouter", envOpen);
  assert.ok(calls.length > 0, "offline stub used to seed cache while open");
  const seededCount = calls.length;

  // Reset spy; then call GET /api/providers with gate CLOSED.
  calls.length = 0;
  const sessionEnv = { BLAST_DB: {}, AUTH_ENABLED: "true", ...envClosed };
  const session = await humanSession(sessionEnv, { origin: ORIGIN, label: "zero-cost-cache" });
  const request = new Request(ORIGIN + "/api/providers", { method: "GET", headers: humanHeaders(session) });
  const response = await providersOnRequest({ request, env: sessionEnv, params: {} });
  assert.equal(response.status, 200);

  // Zero outbound calls on the blocked request; cached `available` not reused.
  assert.equal(calls.length, 0, "fetch spy: zero outbound calls on /api/providers when gate closed");
  assert.ok(seededCount > 0);

  const body = await response.json();
  const ninerouter = body.providers.find((p) => p.id === "ninerouter");
  assert.ok(ninerouter, "ninerouter present");
  assert.equal(ninerouter.available, false);
  assert.equal(ninerouter.availability, "unavailable");
  assert.equal(ninerouter.executable, false);
  assert.equal(ninerouter.reason, ZERO_COST_REASON);
  assert.equal(ninerouter.discovery_mode, "unavailable");
  assert.deepEqual(ninerouter.tools, []);
  assert.equal((ninerouter.tools ?? []).some((t) => t.executable), false);
  assert.equal(ninerouter.health.ok, false);
  assert.equal(JSON.stringify(ninerouter).includes(KEY), false);
});

// ------------------------------- stale registry / adapter scenario -----------

test("stale registry built while gate open + current closed env: blocked, no fetch, no stale available", async () => {
  const { calls, fetchImpl } = spyFetch();
  const envOpen = baseEnv({ ...ZERO_COST, FETCH_IMPL: fetchImpl });
  const envClosed = baseEnv({ FETCH_IMPL: fetchImpl });

  // Build registry + adapter while gate OPEN; seed caches (offline stub).
  const registryOpen = getRegistry(envOpen, { fetch: fetchImpl });
  const adapterOpen = registryOpen.getProvider("ninerouter");
  await getCachedCapabilities(registryOpen, "ninerouter", envOpen);
  await getCachedHealth(adapterOpen, "ninerouter", envOpen);
  calls.length = 0;

  // Reuse STALE registry/adapter but pass CURRENT closed env.
  const caps = await getCachedCapabilities(registryOpen, "ninerouter", envClosed);
  assert.equal(caps.availability, "unavailable");
  assert.equal(caps.reason, ZERO_COST_REASON);
  assert.equal(caps.executable, false);
  assert.deepEqual(caps.tools, []);
  assert.equal(caps.discovery_mode, "unavailable");

  const health = await getCachedHealth(adapterOpen, "ninerouter", envClosed);
  assert.equal(health.ok, false);
  assert.equal(health.available, false);
  assert.equal(health.reason, ZERO_COST_REASON);

  // Adapter re-checks CURRENT server env on every call (ctx.env replaces stale snapshot).
  await assert.rejects(
    () => adapterOpen.models({ fetch: fetchImpl, env: envClosed }),
    (e) => e.code === ZERO_COST_REASON
  );
  const job = await adapterOpen.submitJob(
    { operation: "chat", message: "hi", model: "some-paid-model" },
    { fetch: fetchImpl, env: envClosed }
  );
  assert.equal(job.status, "failed");
  assert.equal(job.error.code, ZERO_COST_REASON);

  assert.equal(calls.length, 0, "fetch spy: zero outbound calls in stale-registry scenario");
});

// --------- adapter constructed gate-open rechecks per call (no captured snapshot)

test("adapter built while gate open rechecks current env on every call", async () => {
  const { calls, fetchImpl } = spyFetch();
  const envOpen = baseEnv({ ...ZERO_COST, FETCH_IMPL: fetchImpl });
  const adapter = createAdapter(envOpen, { fetch: fetchImpl });

  // Construction-time gate open, but per-call current env closes it.
  const closed = baseEnv({ FETCH_IMPL: fetchImpl });
  await assert.rejects(() => adapter.models({ fetch: fetchImpl, env: closed }), (e) => e.code === ZERO_COST_REASON);
  assert.equal(calls.length, 0);

  // selectedModel ignores request model entirely; server-owned `auto` only.
  const job = await adapter.submitJob(
    { operation: "chat", message: "x", model: "paid-model-x", NINEROUTER_ZERO_COST_VERIFIED: "true" },
    { fetch: fetchImpl, env: closed }
  );
  assert.equal(job.status, "failed");
  assert.equal(job.error.code, ZERO_COST_REASON);
  assert.equal(calls.length, 0);
});
