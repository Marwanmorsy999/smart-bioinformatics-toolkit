// OFFLINE: a 20-record multi-FASTA must annotate every protein without
// exceeding the per-invocation subrequest budget (Cloudflare free plan: 50).
// Live staging (2026-12-22) failed 11 of 20 E. coli ribosomal proteins with
// "Too many subrequests by single Worker invocation" before this budget.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { DEFAULT_SUBREQUEST_BUDGET, handleAnnotate } from "../functions/api/protein/workflow.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";

const FIX = new URL("./fixtures/m7_13_protein/", import.meta.url);
const matchesFixture = JSON.parse(readFileSync(new URL("matches-P04637.json", FIX), "utf8"));
const AMINO = "ACDEFGHIKLMNPQRSTVWY";

function syntheticFasta(count, length = 120) {
  let seed = 7;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  const records = [];
  for (let i = 0; i < count; i += 1) {
    let sequence = "M";
    while (sequence.length < length) sequence += AMINO[next() % AMINO.length];
    records.push(`>synthetic_${i + 1}\n${sequence}`);
  }
  return `${records.join("\n")}\n`;
}

function ids() {
  let counter = 1;
  return (kind) => `${kind}_${(counter++).toString(16).padStart(16, "0")}`;
}

function setup(limit = 50) {
  const { db } = createFakeD1AI();
  const env = mockAIEnv(db);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (calls.length > limit) throw new Error("Too many subrequests by single Worker invocation.");
    const md5 = /\/matches\/api\/matches\/([0-9A-F]{32})$/i.exec(String(url))?.[1];
    if (md5) return Response.json({ ...matchesFixture, md5: md5.toUpperCase() });
    if (/\/interpro\/api\/entry\/interpro\/IPR\d{6}$/.test(String(url))) {
      return Response.json({ metadata: { go_terms: [] } });
    }
    return new Response("not found", { status: 404 });
  };
  return { env, calls, fetchImpl };
}

function post(payload) {
  return new Request("https://worker.example.test/api/ai/workflows/protein/annotate", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)
  });
}

test("20 proteins are all annotated within the default subrequest budget", async () => {
  const ctx = setup(50);
  const response = await handleAnnotate(post({ mode: "fasta", fasta_text: syntheticFasta(20) }), ctx.env,
    { fetchImpl: ctx.fetchImpl, idFactory: ids() });
  const body = await response.json();
  assert.equal(body.status, "succeeded", body.error ?? "");
  assert.equal(body.proteins.length, 20);
  assert.deepEqual(body.proteins.filter((protein) => protein.status !== "annotated").map((p) => p.id), []);
  assert.ok(ctx.calls.length <= DEFAULT_SUBREQUEST_BUDGET, `made ${ctx.calls.length} provider calls`);
  // Core Matches lookups come first, one per protein.
  assert.equal(ctx.calls.filter((url) => url.includes("/matches/api/matches/")).length, 20);
});

test("skipped GO lookups are labelled, never silently dropped", async () => {
  const ctx = setup(50);
  const body = await (await handleAnnotate(post({ mode: "fasta", fasta_text: syntheticFasta(20) }), ctx.env,
    { fetchImpl: ctx.fetchImpl, idFactory: ids() })).json();
  const reasons = body.proteins.flatMap((protein) => protein.annotation?.go?.reasons ?? []);
  assert.ok(reasons.some((reason) => /skipped to stay within the per-request provider limit/.test(reason)),
    "expected at least one labelled GO skip for 20 proteins");
});

test("a single protein still gets full GO enrichment", async () => {
  const ctx = setup(50);
  const body = await (await handleAnnotate(post({ mode: "fasta", fasta_text: syntheticFasta(1) }), ctx.env,
    { fetchImpl: ctx.fetchImpl, idFactory: ids() })).json();
  assert.equal(body.status, "succeeded");
  const reasons = body.proteins[0].annotation.go.reasons ?? [];
  assert.ok(!reasons.some((reason) => /skipped to stay within/.test(reason)), reasons.join("; "));
});

test("PROTEIN_SUBREQUEST_BUDGET raises the budget on larger plans", async () => {
  const ctx = setup(1000);
  ctx.env.PROTEIN_SUBREQUEST_BUDGET = "500";
  const body = await (await handleAnnotate(post({ mode: "fasta", fasta_text: syntheticFasta(20) }), ctx.env,
    { fetchImpl: ctx.fetchImpl, idFactory: ids() })).json();
  const reasons = body.proteins.flatMap((protein) => protein.annotation?.go?.reasons ?? []);
  assert.equal(body.status, "succeeded");
  assert.ok(!reasons.some((reason) => /skipped to stay within/.test(reason)));
});
