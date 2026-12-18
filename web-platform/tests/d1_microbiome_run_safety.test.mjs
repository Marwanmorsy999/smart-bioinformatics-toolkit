// D1: microbiome POST /api/ai/workflows/microbiome/run safety gates.
// Offline; injected stub fetch + stub governor; NEVER contacts real Galaxy.
//
// Consent model (Priority One security fix): the ONLY accepted basis is a
// short-lived, owner-bound, single-use token issued by the server-side
// consent preflight and bound to provider=galaxy + actual destination +
// exact operation + server-computed SHA-256 fingerprints of the EXACT reads,
// barcodes and metadata bytes. `consent_granted: true` alone is NOT consent;
// client-supplied digests are never trusted; every consent rejection happens
// BEFORE any Galaxy network request; single-use consumption is atomic.
import test from "node:test";
import assert from "node:assert/strict";

import { handleRun, inspectInputs, validationOf, resolveInputs, LIMITS } from "../functions/api/ai/workflows/microbiome/engine.js";
import { issueMicrobiomeConsent } from "../functions/api/ai/workflows/microbiome/microbiome-consent.js";
import { createFakeD1AI, makePostRequest, mockAIEnv } from "./helpers/fake-d1.mjs";

const OWNER = "usr_test_owner";
const OTHER_OWNER = "usr_other_owner";
const HUMAN = { kind: "human", owner: OWNER, userId: "test_owner" };

const PAYLOAD = {
  reads_text: "@r\nACGT\n+\nIIII\n",
  barcodes_text: "@b\nACGT\n+\nIIII\n",
  metadata_text: "sample-id\tbarcode-sequence\nsampleA\tACGT\n",
  reads_filename: "sequences.fastq",
  barcodes_filename: "barcodes.fastq",
  metadata_filename: "sample-metadata.tsv",
  objective: "D1 safety test",
  approval: true
};

function makeFetch(calls) {
  return async (input, init = {}) => {
    const url = String(input);
    const method = String(init.method ?? "GET").toUpperCase();
    calls.push({ url, method });
    if (method === "GET" && url.endsWith("/api/tools")) return json([]);
    if (method === "GET" && url.includes("/api/workflows")) return json([]);
    if (method === "POST" && url.includes("/api/histories")) return json({ id: "h".repeat(32) });
    if (url.includes("/api/tools/fetch")) return json({ outputs: [{ id: "u".repeat(32), history_id: "h".repeat(32) }], jobs: [{ id: "upload" }] });
    return json({ error: "unexpected", url }, 404);
  };
}
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function governor(reserveImpl) {
  return async () => ({
    initialize: async () => ({}),
    reserve: reserveImpl ?? (async () => ({ ok: true, reservation_id: "rsv_test_0000000000000000" })),
    consume: async () => ({ ok: true }),
    release: async () => ({ ok: true })
  });
}

function env(db, fetchImpl) {
  return {
    ...mockAIEnv(db),
    GALAXY_ENABLED: "true",
    GALAXY_BASE_URL: "https://galaxy.example.invalid",
    GALAXY_API_KEY: "stub-secret",
    FETCH_IMPL: fetchImpl
  };
}

function post(payload) { return makePostRequest(payload, "/api/ai/workflows/microbiome/run"); }

// Issue a REAL server-side consent token bound to the EXACT payload bytes.
async function issueConsent(db, payload, e, owner = OWNER) {
  const resolved = await resolveInputs(payload, { fetch: e.FETCH_IMPL }, { sampleBytes: LIMITS.publicSampleBytes });
  const validation = validationOf(inspectInputs(resolved));
  assert.equal(validation.status, "pass", "test fixture must be valid");
  return issueMicrobiomeConsent(db, { owner, resolved, env: e });
}

async function run(opts = {}, payload = PAYLOAD, { consent = true, owner = OWNER } = {}) {
  const calls = [];
  const { db, state } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(db, fetchImpl);
  let body = payload;
  if (consent) {
    const issued = await issueConsent(db, payload, e, owner);
    body = { ...payload, consent_id: issued.id };
  }
  const response = await handleRun(post(body), e, {
    fetchImpl,
    principalResolver: async () => ({ kind: "human", owner, userId: "test_owner" }),
    governorFactory: governor(),
    ...opts
  });
  return { response, calls, state, db };
}

const galaxyCalls = (calls) => calls.filter((c) => c.url.includes("galaxy") || /\/api\//.test(c.url));

// ------------------------------------------------------------- (1) verified human

test("D1.1 anonymous public request without one-use consent -> 403 and zero Galaxy calls", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const res = await handleRun(post(PAYLOAD), env(db, fetchImpl), {
    fetchImpl, principalResolver: async () => null, governorFactory: governor()
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, "consent_required");
  assert.equal(galaxyCalls(calls).length, 0);
});

test("D1.1 operator token does not replace public single-use consent -> 403 and zero Galaxy calls", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const res = await handleRun(post(PAYLOAD), env(db, fetchImpl), {
    fetchImpl, principalResolver: async () => ({ kind: "operator", owner: "owner_x" }), governorFactory: governor()
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, "consent_required");
  assert.equal(galaxyCalls(calls).length, 0);
});

test("D1.1 auth configuration is not required for the public path; no consent -> 403", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const res = await handleRun(post(PAYLOAD), env(db, fetchImpl), {
    fetchImpl, principalResolver: async () => ({ error: "auth_unconfigured" }), governorFactory: governor()
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, "consent_required");
  assert.equal(galaxyCalls(calls).length, 0);
});

// ------------------------------------------------------------- (2) strict approval

test("D1.2 no approval -> 403 zero Galaxy calls", async () => {
  const { approval, ...noApproval } = PAYLOAD;
  const { response, calls } = await run({}, noApproval);
  assert.equal(response.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("D1.2 approval:false -> 403 zero calls", async () => {
  const { response, calls } = await run({}, { ...PAYLOAD, approval: false });
  assert.equal(response.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("D1.2 truthy non-strict approval ('true' string / 1) -> 403 zero calls", async () => {
  for (const value of ["true", 1, "yes", {}]) {
    const { response, calls } = await run({}, { ...PAYLOAD, approval: value });
    assert.equal(response.status, 403, `approval=${JSON.stringify(value)}`);
    assert.equal(galaxyCalls(calls).length, 0);
  }
});

// ------------------------------------------------------- (3) strict server consent

test("SEC missing consent token is rejected (no consent basis at all) -> 403 zero calls", async () => {
  const { response, calls } = await run({}, PAYLOAD, { consent: false });
  assert.equal(response.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC consent_granted:true ALONE is rejected (no server-issued token) -> 403 zero calls", async () => {
  const { response, calls } = await run({}, { ...PAYLOAD, consent_granted: true }, { consent: false });
  assert.equal(response.status, 403, await response.clone().text());
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC consent_granted variants (truthy non-strict) are rejected -> 403 zero calls", async () => {
  for (const value of ["true", 1, "yes", {}, true]) {
    const { response, calls } = await run({}, { ...PAYLOAD, consent_granted: value }, { consent: false });
    assert.equal(response.status, 403, `consent=${JSON.stringify(value)}`);
    assert.equal(galaxyCalls(calls).length, 0);
  }
});

test("SEC malformed/unknown consent_id is rejected -> 403 zero calls", async () => {
  const { response, calls } = await run({}, { ...PAYLOAD, consent_id: "not-a-pcon-id" }, { consent: false });
  assert.equal(response.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC unknown but well-formed consent_id is rejected -> 403 zero calls", async () => {
  const { response, calls } = await run({}, { ...PAYLOAD, consent_id: "pcon_0000000000000000" }, { consent: false });
  assert.equal(response.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC forged/client-asserted digest cannot authorize data -> 403 zero calls", async () => {
  // Attacker supplies a consent-shaped id AND claims the sha256 matches.
  const forged = {
    ...PAYLOAD, consent_id: "pcon_" + "a".repeat(16),
    sha256: "0".repeat(64), reads_sha256: "0".repeat(64),
    barcodes_sha256: "0".repeat(64), metadata_sha256: "0".repeat(64),
    dataset_sha256: "0".repeat(64), fingerprint: "0".repeat(64)
  };
  const { response, calls } = await run({}, forged, { consent: false });
  assert.equal(response.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC changing reads invalidates consent -> 403 zero calls", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(db, fetchImpl);
  const issued = await issueConsent(db, PAYLOAD, e);
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id, reads_text: "@r\nTTTT\n+\nIIII\n" }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 403, await res.clone().text());
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC changing barcodes invalidates consent -> 403 zero calls", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(db, fetchImpl);
  const issued = await issueConsent(db, PAYLOAD, e);
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id, barcodes_text: "@b\nACGT\n+\nIIII\n@b2\nTTTT\n+\nIIII\n" }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC changing metadata invalidates consent -> 403 zero calls", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(db, fetchImpl);
  const issued = await issueConsent(db, PAYLOAD, e);
  // still valid metadata, but a DIFFERENT sample id changes the exact bytes
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id,
    metadata_text: "sample-id\tbarcode-sequence\nsampleB\tACGT\n" }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 403, await res.clone().text());
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC changing a filename invalidates consent -> 403 zero calls", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(db, fetchImpl);
  const issued = await issueConsent(db, PAYLOAD, e);
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id, reads_filename: "other.fastq" }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC a different owner is rejected -> 403 zero calls", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(db, fetchImpl);
  // consent issued to OTHER_OWNER...
  const issued = await issueConsent(db, PAYLOAD, e, OTHER_OWNER);
  // ...but used by OWNER
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 403, await res.clone().text());
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC wrong provider on the consent record is rejected -> 403 zero calls", async () => {
  const calls = [];
  const fake = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(fake.db, fetchImpl);
  const issued = await issueConsent(fake.db, PAYLOAD, e);
  const row = (fake.state.tables.provider_consents ?? []).find((r) => r.public_id === issued.id);
  row.provider = "smartsbio"; // tamper: consent was for another provider
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC wrong destination on the consent record is rejected -> 403 zero calls", async () => {
  const calls = [];
  const fake = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(fake.db, fetchImpl);
  const issued = await issueConsent(fake.db, PAYLOAD, e);
  const row = (fake.state.tables.provider_consents ?? []).find((r) => r.public_id === issued.id);
  row.destination = "https://evil.example.invalid"; // tamper destination
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC destination changed between preflight and run is rejected -> 403 zero calls", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(db, fetchImpl);
  const issued = await issueConsent(db, PAYLOAD, e); // bound to galaxy.example.invalid
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }),
    { ...e, GALAXY_BASE_URL: "https://other-galaxy.example.invalid" }, {
      fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
    });
  assert.equal(res.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC wrong operation on the consent record is rejected -> 403 zero calls", async () => {
  const calls = [];
  const fake = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(fake.db, fetchImpl);
  const issued = await issueConsent(fake.db, PAYLOAD, e);
  const row = (fake.state.tables.provider_consents ?? []).find((r) => r.public_id === issued.id);
  row.operation = "submit_job"; // not the microbiome operation
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC expired consent is rejected -> 403 zero calls", async () => {
  const calls = [];
  const fake = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(fake.db, fetchImpl);
  const issued = await issueConsent(fake.db, PAYLOAD, e);
  const row = (fake.state.tables.provider_consents ?? []).find((r) => r.public_id === issued.id);
  row.expires_at = new Date(Date.now() - 1000).toISOString(); // already expired
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 403, await res.clone().text());
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC already-consumed consent is rejected -> 403 zero calls", async () => {
  const calls = [];
  const fake = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(fake.db, fetchImpl);
  const issued = await issueConsent(fake.db, PAYLOAD, e);
  const row = (fake.state.tables.provider_consents ?? []).find((r) => r.public_id === issued.id);
  row.used_at = new Date().toISOString(); row.granted = 0;
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("SEC replay: a second run with the same consent is rejected; consent consumed exactly once", async () => {
  const calls = [];
  const fake = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(fake.db, fetchImpl);
  const issued = await issueConsent(fake.db, PAYLOAD, e);
  const body = { ...PAYLOAD, consent_id: issued.id };
  const first = await handleRun(post(body), e, { fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor() });
  assert.equal(first.status, 202, await first.clone().text());
  const callsAfterFirst = calls.length;
  const second = await handleRun(post(body), e, { fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor() });
  assert.equal(second.status, 403, await second.clone().text());
  // no additional Galaxy calls on the replayed request
  assert.equal(calls.length, callsAfterFirst);
  const row = (fake.state.tables.provider_consents ?? []).find((r) => r.public_id === issued.id);
  assert.equal(Number(row.granted), 0);
  assert.ok(row.used_at, "consent marked used");
});

test("SEC concurrent requests cannot both consume the same approval", async () => {
  const fake = createFakeD1AI();
  const calls = [];
  const fetchImpl = makeFetch(calls);
  const e = env(fake.db, fetchImpl);
  const issued = await issueConsent(fake.db, PAYLOAD, e);
  const body = { ...PAYLOAD, consent_id: issued.id };
  const [a, b] = await Promise.all([
    handleRun(post(body), e, { fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor() }),
    handleRun(post(body), e, { fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor() })
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [202, 403], `one success + one consent rejection, got ${statuses}`);
  const row = (fake.state.tables.provider_consents ?? []).find((r) => r.public_id === issued.id);
  assert.equal(Number(row.granted), 0);
});

test("SEC exact valid consent is consumed once and proceeds through governor + upload in order", async () => {
  const events = [];
  const calls = [];
  const fake = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(fake.db, fetchImpl);
  const issued = await issueConsent(fake.db, PAYLOAD, e);
  const rowBefore = (fake.state.tables.provider_consents ?? []).find((r) => r.public_id === issued.id);
  assert.equal(Number(rowBefore.granted), 1, "consent issued unused");
  const g = async () => ({
    initialize: async () => ({}),
    reserve: async (args) => { events.push(["reserve", args]); return { ok: true, reservation_id: "rsv_test_0000000000000000" }; },
    consume: async (id, n) => { events.push(["consume_governor", id, n]); return { ok: true }; },
    release: async (id) => { events.push(["release", id]); return { ok: true }; }
  });
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), e, { fetchImpl, principalResolver: async () => HUMAN, governorFactory: g });
  assert.equal(res.status, 202, await res.clone().text());
  const reserveEvent = events.find((e2) => e2[0] === "reserve");
  assert.ok(reserveEvent, "governor reserve called");
  assert.equal(reserveEvent[1].provider, "galaxy");
  assert.equal(reserveEvent[1].unit, "jobs");
  assert.equal(reserveEvent[1].amount, 1);
  assert.ok(events.some((e2) => e2[0] === "consume_governor" && e2[1] === "rsv_test_0000000000000000" && e2[2] === 1), "governor consume on success");
  // upload happened AFTER reservation; consent consumed exactly once
  const uploadIndex = calls.findIndex((c) => c.url.includes("/api/tools/fetch"));
  assert.ok(uploadIndex >= 0, "Galaxy upload happened");
  const row = (fake.state.tables.provider_consents ?? []).find((r) => r.public_id === issued.id);
  assert.equal(Number(row.granted), 0, "consent spent");
  assert.ok(row.used_at, "used_at set");
});

test("SEC rejected consent makes zero external provider calls", async () => {
  const variants = [
    { ...PAYLOAD }, // no consent
    { ...PAYLOAD, consent_granted: true }, // legacy bypass
    { ...PAYLOAD, consent_id: "pcon_0000000000000000" },
    { ...PAYLOAD, consent_id: "garbage" }
  ];
  for (const payload of variants) {
    const calls = [];
    const { db } = createFakeD1AI();
    const fetchImpl = makeFetch(calls);
    const res = await handleRun(post(payload), env(db, fetchImpl), { fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor() });
    assert.ok(res.status >= 400, `rejected ${JSON.stringify(payload)}`);
    assert.equal(galaxyCalls(calls).length, 0, `zero provider calls for ${JSON.stringify(payload)}`);
  }
});

// ------------------------------------------------------------- (4) GALAXY_ENABLED

test("D1.4 GALAXY_ENABLED not 'true' -> 503 zero calls", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const base = env(db, fetchImpl);
  const issued = await issueConsent(db, PAYLOAD, base); // issued while enabled...
  for (const value of [undefined, "false", "1", "TRUE", "yes", true]) {
    const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), { ...base, GALAXY_ENABLED: value }, {
      fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
    });
    assert.equal(res.status, 503, `GALAXY_ENABLED=${String(value)}`);
  }
  assert.equal(galaxyCalls(calls).length, 0);
});

test("D1.4 provider unconfigured -> 503 zero calls", async () => {
  const calls = [];
  const { db } = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const base = env(db, fetchImpl);
  const issued = await issueConsent(db, PAYLOAD, base);
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), { ...base, GALAXY_BASE_URL: "", GALAXY_API_KEY: "" }, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 503);
  assert.equal(galaxyCalls(calls).length, 0);
});

// ------------------------------------------------------------- (5) governor

test("D1.5 governor reserve failure -> no Galaxy call", async () => {
  const { response, calls } = await run({
    governorFactory: governor(async () => ({ ok: false, reason: "budget_unknown" }))
  });
  assert.equal(response.status, 503);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("D1.5 governor budget_exhausted -> 429 no Galaxy call", async () => {
  const { response, calls } = await run({
    governorFactory: governor(async () => ({ ok: false, reason: "budget_exhausted" }))
  });
  assert.equal(response.status, 429);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("D1.5 governorFactory throws -> 503 fail closed no Galaxy call", async () => {
  const { response, calls } = await run({ governorFactory: async () => { throw new Error("no budget store"); } });
  assert.equal(response.status, 503);
  assert.equal(galaxyCalls(calls).length, 0);
});

test("D1.5 governor reserve galaxy jobs:1 BEFORE upload; consume on success", async () => {
  const events = [];
  const calls = [];
  const fake = createFakeD1AI();
  const fetchImpl = makeFetch(calls);
  const e = env(fake.db, fetchImpl);
  const issued = await issueConsent(fake.db, PAYLOAD, e);
  const g = async () => ({
    initialize: async () => ({}),
    reserve: async (args) => { events.push(["reserve", args]); return { ok: true, reservation_id: "rsv_test_0000000000000000" }; },
    consume: async (id, n) => { events.push(["consume", id, n]); return { ok: true }; },
    release: async (id) => { events.push(["release", id]); return { ok: true }; }
  });
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: g
  });
  assert.equal(res.status, 202, await res.clone().text());
  const reserveEvent = events.find((e2) => e2[0] === "reserve");
  assert.ok(reserveEvent, "reserve called");
  assert.equal(reserveEvent[1].provider, "galaxy");
  assert.equal(reserveEvent[1].unit, "jobs");
  assert.equal(reserveEvent[1].amount, 1);
  assert.ok(events.some((e2) => e2[0] === "consume" && e2[1] === "rsv_test_0000000000000000" && e2[2] === 1), "consume on success");
  assert.equal(events.some((e2) => e2[0] === "release"), false, "no release on success");
});

// ------------------------------------------------------------- (6) ownership before upload

test("D1.6 ownership inserted with verified owner BEFORE any upload; never null", async () => {
  const order = [];
  const fake = createFakeD1AI();
  const e0 = env(fake.db, null);
  const fetchImpl0 = makeFetch([]);
  e0.FETCH_IMPL = fetchImpl0;
  const issued = await issueConsent(fake.db, PAYLOAD, e0);
  const basePrepare = fake.db.prepare.bind(fake.db);
  fake.db.prepare = (sql) => {
    const stmt = basePrepare(sql);
    const baseRun = stmt.run.bind(stmt);
    stmt.run = async (...args) => { order.push(sql); return baseRun(...args); };
    return stmt;
  };
  let uploadOrderIndex = -1;
  let ownershipOrderIndex = -1;
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    if (url.includes("/api/tools/fetch")) {
      uploadOrderIndex = order.length;
      ownershipOrderIndex = order.findIndex((s) => /INSERT OR REPLACE INTO microbiome_run_ownership/i.test(s));
      assert.ok(ownershipOrderIndex >= 0, "ownership inserted before upload");
      assert.ok(ownershipOrderIndex < uploadOrderIndex);
    }
    return makeFetch([])(input, init);
  };
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), env(fake.db, fetchImpl), {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 202, await res.clone().text());
  const ownershipInsert = order.find((s) => /INSERT OR REPLACE INTO microbiome_run_ownership/i.test(s));
  assert.ok(ownershipInsert, "ownership inserted");
  assert.ok(uploadOrderIndex >= 0, "upload happened after ownership");
});

test("D1.6 ownership row has verified owner and no external successful job left ownerless", async () => {
  const fake = createFakeD1AI();
  const calls = [];
  const fetchImpl = makeFetch(calls);
  const e = env(fake.db, fetchImpl);
  const issued = await issueConsent(fake.db, PAYLOAD, e);
  const res = await handleRun(post({ ...PAYLOAD, consent_id: issued.id }), e, {
    fetchImpl, principalResolver: async () => HUMAN, governorFactory: governor()
  });
  assert.equal(res.status, 202, await res.clone().text());
  const ownership = fake.state.tables.microbiome_run_ownership ?? [];
  assert.equal(ownership.length, 1);
  assert.equal(ownership[0].owner, OWNER, "verified owner");
  assert.notEqual(ownership[0].owner, null);
  assert.equal(ownership[0].is_demo, 0);
});

// ------------------------------------------------------------- (7/8) preserve behavior + chat refusal intact

test("D1.8 strict `approval` is separate from `approved`; `approved` alone does not satisfy", async () => {
  const { approval, ...rest } = PAYLOAD;
  const { response, calls } = await run({}, { ...rest, approved: true });
  assert.equal(response.status, 403);
  assert.equal(galaxyCalls(calls).length, 0);
});
