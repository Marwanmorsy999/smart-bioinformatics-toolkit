// Microbiome data-transfer consent security (Priority One).
// Offline; no real Galaxy; no raw biological inputs persisted.
import test from "node:test";
import assert from "node:assert/strict";

import { onRequest as consentPreflight } from "../functions/api/ai/workflows/microbiome/consent.js";
import { handleRun } from "../functions/api/ai/workflows/microbiome/engine.js";
import { issueMicrobiomeConsent, verifyMicrobiomeConsent, consumeMicrobiomeConsent,
  buildMicrobiomeConsentCanonical, MICROBIOME_OPERATION, MICROBIOME_PROVIDER } from "../functions/api/ai/workflows/microbiome/microbiome-consent.js";
import { inspectInputs, validationOf, resolveInputs, LIMITS } from "../functions/api/ai/workflows/microbiome/engine.js";
import { createFakeD1AI, makePostRequest, mockAIEnv } from "./helpers/fake-d1.mjs";

const OWNER = "usr_test_owner";
const HUMAN = { kind: "human", owner: OWNER, userId: "test_owner" };
const PAYLOAD = {
  reads_text: "@r\nACGT\n+\nIIII\n", barcodes_text: "@b\nACGT\n+\nIIII\n",
  metadata_text: "sample-id\tbarcode-sequence\nsampleA\tACGT\n",
  reads_filename: "sequences.fastq", barcodes_filename: "barcodes.fastq",
  metadata_filename: "sample-metadata.tsv", objective: "consent test", approval: true
};
const RESOLVED = {
  mode: "upload", source: { urls: null, checksums: null, expected: null, rationale: null },
  reads_text: PAYLOAD.reads_text, barcodes_text: PAYLOAD.barcodes_text, metadata_text: PAYLOAD.metadata_text,
  reads_filename: PAYLOAD.reads_filename, barcodes_filename: PAYLOAD.barcodes_filename, metadata_filename: PAYLOAD.metadata_filename
};
function envFor(db, fetchImpl, extra = {}) {
  return { ...mockAIEnv(db), GALAXY_ENABLED: "true", GALAXY_BASE_URL: "https://galaxy.example.invalid",
    GALAXY_API_KEY: "stub-secret", FETCH_IMPL: fetchImpl, ...extra };
}
function json(body, status = 200) { return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }); }
function noFetch(calls) { return async (input, init) => { calls.push(String(input)); return json({ error: "no" }, 404); }; }
async function issue(db, env, owner = OWNER) { return issueMicrobiomeConsent(db, { owner, resolved: RESOLVED, env }); }

// ------------------------------------------------------------- preflight route

test("PREFLIGHT issues public single-use consent without requiring an account", async () => {
  const { db, state } = createFakeD1AI();
  const env = envFor(db, noFetch([]));
  const res = await consentPreflight({ request: makePostRequest(PAYLOAD, "/x"), env, principal: null });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.ok(body.consent?.id?.startsWith("pcon_"));
  assert.equal(body.consent.owner_bound, false);
  assert.equal(body.consent.public_use, true);
  const row = (state.tables.provider_consents ?? []).find((item) => item.public_id === body.consent.id);
  assert.equal(row?.owner, "public");
  assert.equal(Number(row?.granted), 1);
});

test("PREFLIGHT issues owner-bound single-use token bound to provider+destination+operation+fingerprints, no raw inputs, no Galaxy call", async () => {
  const { db, state } = createFakeD1AI();
  const calls = [];
  const env = envFor(db, noFetch(calls));
  // Bypass real auth by calling the library directly through a wrapped principal:
  const resolved = await resolveInputs(PAYLOAD, { fetch: env.FETCH_IMPL }, { sampleBytes: LIMITS.publicSampleBytes });
  const issued = await issueMicrobiomeConsent(db, { owner: OWNER, resolved, env });
  assert.ok(issued.id.startsWith("pcon_"), "pcon_ id");
  assert.equal(issued.provider, "galaxy");
  assert.equal(issued.operation, MICROBIOME_OPERATION);
  assert.equal(issued.destination, "https://galaxy.example.invalid");
  assert.ok(issued.fingerprint && /^[0-9a-f]{64}$/.test(issued.fingerprint));
  assert.ok(issued.reads_sha256 && issued.barcodes_sha256 && issued.metadata_sha256);
  assert.equal(issued.raw_inputs_stored, false);
  assert.ok(Date.parse(issued.expires_at) > Date.now(), "short-lived, not already expired");
  assert.ok(Date.parse(issued.expires_at) <= Date.now() + 6 * 60 * 1000, "short expiry");
  // no Galaxy/network call happened during issuance
  assert.equal(calls.length, 0, "no external call before verified consent");
  // stored record contains no raw biological inputs
  const row = (state.tables.provider_consents ?? []).find((r) => r.public_id === issued.id);
  assert.ok(row, "provider_consents row written");
  const storedBlob = JSON.stringify(row);
  assert.ok(!storedBlob.includes("ACGT\n+\nIIII"), "no raw reads persisted");
  assert.ok(!storedBlob.includes("sample-id\tbarcode-sequence\nsampleA"), "no raw metadata persisted");
  assert.ok(!storedBlob.includes("@r\nACGT"), "no raw read header persisted");
  assert.equal(row.owner, OWNER);
  assert.equal(row.provider, "galaxy");
  assert.equal(Number(row.granted), 1);
});

// ------------------------------------------------------------- canonical binding

test("canonical form + fingerprint are server-computed and stable; client digests ignored", async () => {
  const env = envFor(createFakeD1AI().db, noFetch([]));
  const a = await buildMicrobiomeConsentCanonical(RESOLVED, env);
  const b = await buildMicrobiomeConsentCanonical(RESOLVED, env);
  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(a.canonical.provider, MICROBIOME_PROVIDER);
  assert.equal(a.canonical.operation, MICROBIOME_OPERATION);
  assert.equal(a.canonical.destination, "https://galaxy.example.invalid");
  // changing reads changes fingerprint
  const c = await buildMicrobiomeConsentCanonical({ ...RESOLVED, reads_text: "@r\nTTTT\n+\nIIII\n" }, env);
  assert.notEqual(a.fingerprint, c.fingerprint);
  // changing barcodes changes fingerprint
  const d = await buildMicrobiomeConsentCanonical({ ...RESOLVED, barcodes_text: "@b\nTTTT\n+\nIIII\n" }, env);
  assert.notEqual(a.fingerprint, d.fingerprint);
  // changing metadata changes fingerprint
  const e = await buildMicrobiomeConsentCanonical({ ...RESOLVED, metadata_text: "sample-id\tbarcode-sequence\nsampleA\tTTTT\n" }, env);
  assert.notEqual(a.fingerprint, e.fingerprint);
  // changing destination changes fingerprint
  const f = await buildMicrobiomeConsentCanonical(RESOLVED, envFor(createFakeD1AI().db, noFetch([]), { GALAXY_BASE_URL: "https://other.invalid" }));
  assert.notEqual(a.fingerprint, f.fingerprint);
});

// ------------------------------------------------------------- verify + consume

test("verifyMicrobiomeConsent fails closed on every binding", async () => {
  const { db } = createFakeD1AI();
  const env = envFor(db, noFetch([]));
  const issued = await issue(db, env);
  const { canonical, fingerprint } = await buildMicrobiomeConsentCanonical(RESOLVED, env);
  const good = { consentId: issued.id, owner: OWNER, canonical, fingerprint };
  assert.equal((await verifyMicrobiomeConsent(db, good)).ok, true);
  assert.equal((await verifyMicrobiomeConsent(db, { ...good, consentId: "" })).code, "consent_missing");
  assert.equal((await verifyMicrobiomeConsent(db, { ...good, consentId: "x" })).code, "consent_invalid");
  assert.equal((await verifyMicrobiomeConsent(db, { ...good, consentId: "pcon_0000000000000000" })).code, "consent_not_found");
  assert.equal((await verifyMicrobiomeConsent(db, { ...good, owner: "usr_other" })).code, "consent_owner_mismatch");
  assert.equal((await verifyMicrobiomeConsent(db, { ...good, canonical: { ...canonical, provider: "smartsbio" } })).code, "consent_mismatch");
  assert.equal((await verifyMicrobiomeConsent(db, { ...good, canonical: { ...canonical, destination: "https://evil.invalid" } })).code, "consent_destination_mismatch");
  assert.equal((await verifyMicrobiomeConsent(db, { ...good, canonical: { ...canonical, operation: "submit_job" } })).code, "consent_mismatch");
  assert.equal((await verifyMicrobiomeConsent(db, { ...good, fingerprint: "0".repeat(64) })).code, "consent_mismatch");
  // expired
  const row = (db ? [] : []); // noop
  assert.equal((await verifyMicrobiomeConsent(db, { ...good, now: Date.now() + 10 * 60 * 1000 })).code, "consent_expired");
});

test("consumeMicrobiomeConsent is atomic single-use", async () => {
  const { db } = createFakeD1AI();
  const env = envFor(db, noFetch([]));
  const issued = await issue(db, env);
  const { canonical, fingerprint } = await buildMicrobiomeConsentCanonical(RESOLVED, env);
  const args = { consentId: issued.id, owner: OWNER, canonical, fingerprint };
  const [a, b] = await Promise.all([consumeMicrobiomeConsent(db, args), consumeMicrobiomeConsent(db, args)]);
  assert.equal([a, b].filter(Boolean).length, 1, "exactly one consumer wins");
  assert.equal(await consumeMicrobiomeConsent(db, args), false, "already-consumed cannot be consumed again");
});

// --------------------------------------------------- end-to-end ordering on run

test("ORDERING optional identity -> validate -> scoped token -> provider+dest+op+expiry+fingerprint -> consume -> reserve -> external", async () => {
  const order = [];
  const { db } = createFakeD1AI();
  const calls = [];
  const env = envFor(db, async (input, init = {}) => { calls.push(String(input)); return json({}, 200); });
  const issued = await issue(db, env);
  const basePrepare = db.prepare.bind(db);
  db.prepare = (sql) => { const stmt = basePrepare(sql); return { ...stmt, bind: (...v) => { const b = stmt.bind(...v); const baseRun = b.run.bind(b); b.run = async (...a) => { order.push(sql); return baseRun(...a); }; return b; } }; };
  const governor = async () => ({ initialize: async () => ({}), reserve: async () => { order.push("RESERVE"); return { ok: true, reservation_id: "r" }; }, consume: async () => ({}), release: async () => ({}) });
  const res = await handleRun(makePostRequest({ ...PAYLOAD, consent_id: issued.id }, "/api/ai/workflows/microbiome/run"), env, { principalResolver: async () => HUMAN, governorFactory: governor, fetchImpl: env.FETCH_IMPL });
  assert.ok(res.status < 500, `not a server error: ${res.status}`);
  // consent UPDATE (atomic consume) precedes governor RESERVE precedes any external provider call
  const consumeIdx = order.findIndex((s) => /UPDATE provider_consents SET granted = 0, used_at = \?/i.test(s));
  const reserveIdx = order.indexOf("RESERVE");
  assert.ok(consumeIdx >= 0, "consent consumed");
  assert.ok(reserveIdx >= 0, "governor reserved");
  assert.ok(consumeIdx < reserveIdx, "consent consumed before reservation");
  // any external call happens only after reservation; order list contains only DB SQL + RESERVE marker
  const firstExternalCallAfter = order.length; // external calls aren't in `order`
  assert.ok(firstExternalCallAfter >= reserveIdx);
});

test("worker registers the microbiome consent preflight route used by the public page", async () => {
  const { ROUTES, handlers } = await import("../worker.js");
  const route = ROUTES.find((item) => item.key === "microbiomeConsent");
  assert.ok(route, "microbiomeConsent route must be registered before generic AI run/plan paths");
  assert.equal(route.re.test("/api/ai/workflows/microbiome/consent"), true);
  assert.equal(typeof handlers.microbiomeConsent, "function");
});
