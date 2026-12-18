// D4: live InterProScan 6 (Route B) requires server-checked confirm === true.
// Offline; injected fetch; never contacts real EBI. Route A unchanged.
import test from "node:test";
import assert from "node:assert/strict";

import { handleAnnotate, proteinHandlers } from "../functions/api/protein/workflow.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";

const EMAIL = "iprscan6-staging@example.invalid"; // fictional
const JOB_ID = "iprscan6-FIXTURE-20261126-000000-0000-00000000-p1m"; // labelled fixture
const SEQUENCE = "MVHLTVEEKSAVTALWGKVNVDEVGGEALGRLLVVYPWTQRFFESFGDLSTPDAVMGNPKV"
  + "KAHGKKVLGAFSDGLAHLDNLKGTFATLSELHCDKLHVDPENFRLLGNVLVCVLAHHFGKE"
  + "FTPPVQAAYQKVVAGVANALAHKYH";
const FASTA = `>P68871 variant\n${SEQUENCE.match(/.{1,60}/g).join("\n")}\n`;

function setup() {
  const { db, state } = createFakeD1AI();
  const env = mockAIEnv(db);
  env.INTERPROSCAN_EMAIL = EMAIL;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    // Matches API (Route A) returns 404; iprscan6/run returns fixture job id.
    if (u.includes("/matches/api/matches/")) return new Response("{}", { status: 404 });
    if (u.endsWith("/iprscan6/run")) return new Response(JOB_ID, { status: 200 });
    if (u.includes("/iprscan6/status/")) return new Response("RUNNING", { status: 200 });
    return new Response("{}", { status: 404 });
  };
  return { db, state, env, calls, fetchImpl };
}

function post(payload) {
  return new Request("https://worker.example.test/api/ai/workflows/protein/annotate", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)
  });
}

const submissions = (calls) => calls.filter((c) => c.url.endsWith("/iprscan6/run"));

test("D4: human + email + single protein but confirm missing -> 403 no provider call", async () => {
  const ctx = setup();
  const res = await handleAnnotate(post({ mode: "fasta", fasta_text: FASTA, route: "iprscan6" }),
    ctx.env, { fetchImpl: ctx.fetchImpl, owner: "usr_test_owner" });
  assert.equal(res.status, 403);
  assert.equal(submissions(ctx.calls).length, 0, "no EBI call");
  // and no provider call at all on the iprscan6 route before confirm
  assert.equal(ctx.calls.filter((c) => c.url.includes("iprscan6")).length, 0);
});

test("D4: human + email + single protein + confirm:false -> 403 no provider call", async () => {
  const ctx = setup();
  const res = await handleAnnotate(post({ mode: "fasta", fasta_text: FASTA, route: "iprscan6", confirm: false }),
    ctx.env, { fetchImpl: ctx.fetchImpl, owner: "usr_test_owner" });
  assert.equal(res.status, 403);
  assert.equal(submissions(ctx.calls).length, 0);
});

test("D4: truthy non-strict confirm ('true' string) -> 403 no provider call", async () => {
  const ctx = setup();
  const res = await handleAnnotate(post({ mode: "fasta", fasta_text: FASTA, route: "iprscan6", confirm: "true" }),
    ctx.env, { fetchImpl: ctx.fetchImpl, owner: "usr_test_owner" });
  assert.equal(res.status, 403);
  assert.equal(submissions(ctx.calls).length, 0);
});

test("D4: human + email + single protein + confirm:true -> submit once (attempts:1)", async () => {
  const ctx = setup();
  const res = await handleAnnotate(post({ mode: "fasta", fasta_text: FASTA, route: "iprscan6", confirm: true }),
    ctx.env, { fetchImpl: ctx.fetchImpl, owner: "usr_test_owner" });
  assert.equal(res.status, 202, await res.clone().text());
  assert.equal(submissions(ctx.calls).length, 1, "submitted exactly once");
  const form = new URLSearchParams(submissions(ctx.calls)[0].init.body);
  assert.equal(form.get("email"), EMAIL);
  assert.equal(form.get("stype"), "p");
  assert.equal(form.get("sequence"), SEQUENCE);
  // consent recorded in existing audit log
  const audit = ctx.state.tables.audit_events ?? [];
  assert.ok(audit.some((a) => a.action === "protein_iprscan6_confirmation"), "consent/audit recorded");
});

test("D4: confirm:true but no contact email -> no provider call", async () => {
  const ctx = setup();
  ctx.env.INTERPROSCAN_EMAIL = "";
  const res = await handleAnnotate(post({ mode: "fasta", fasta_text: FASTA, route: "iprscan6", confirm: true }),
    ctx.env, { fetchImpl: ctx.fetchImpl, owner: "usr_test_owner" });
  assert.equal(res.status, 503);
  assert.equal(submissions(ctx.calls).length, 0);
});

test("D4: confirm:true but multiple proteins -> no provider call", async () => {
  const ctx = setup();
  const two = `>a\n${SEQUENCE.match(/.{1,60}/g).join("\n")}\n>b\nACDEFGHIKLMNPQRSTVWYACDEFGHIKLMNPQRSTVWY\n`;
  const res = await handleAnnotate(post({ mode: "fasta", fasta_text: two, route: "iprscan6", confirm: true }),
    ctx.env, { fetchImpl: ctx.fetchImpl, owner: "usr_test_owner" });
  assert.equal(res.status, 400);
  assert.equal(submissions(ctx.calls).length, 0);
});

test("D4: Route A (precomputed) does NOT require confirm", async () => {
  const ctx = setup();
  const res = await handleAnnotate(post({ mode: "fasta", fasta_text: FASTA }), ctx.env,
    { fetchImpl: ctx.fetchImpl, owner: "usr_test_owner" });
  // Route A runs without `confirm`; not gated on iprscan6 confirmation.
  assert.ok(res.status === 200 || res.status === 503);
  assert.equal(submissions(ctx.calls).length, 0, "Route A never submits");
});

test("D4: anonymous public protein Run can explicitly start a confirmed InterProScan job", async () => {
  const ctx = setup();
  const handlers = proteinHandlers();
  const original = globalThis.fetch;
  globalThis.fetch = ctx.fetchImpl;
  try {
    // No session cookie and no operator token: the run receives the separate public scope.
    const req = post({ mode: "fasta", fasta_text: FASTA, route: "iprscan6", confirm: true });
    const res = await handlers.proteinAnnotate({ request: req, env: ctx.env });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.status, "running");
    assert.equal(body.provider_job_id, JOB_ID);
    assert.equal(submissions(ctx.calls).length, 1, "one Run click submits one provider job");
  } finally { globalThis.fetch = original; }
});
