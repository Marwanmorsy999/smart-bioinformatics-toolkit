// M7.10 results-handler tests. EVERY provider response is a FIXTURE returned
// by a stubbed fetch. No live NCBI request, no CMD=Put, no new RID, no 9Router.
import test from "node:test";
import assert from "node:assert/strict";
import { strToU8, zipSync } from "fflate";

import { ALLOWED_DATABASE, BLAST_RETRIEVAL_ACTION, fetchUpstreamJson2, hashInput, SQL } from "../functions/api/blast/_lib.js";
import { handleResults } from "../functions/api/blast/results/[rid].js";
import { createFakeD1, makeGetRequest } from "./helpers/fake-d1.mjs";
import {
  JSON2_FIXTURE_TEXT,
  JSON2_NO_HITS_FIXTURE_TEXT,
  NCBI_JSON2_FIXTURE_TEXT
} from "./fixtures/m7_10_json2_fixture.mjs";

const T0 = Date.parse("2026-11-26T10:00:00.000Z");
const RID = "M7T10RID123";

const READY_BODY = `<html><body><!-- QBlastInfoBegin\nStatus=READY\nQBlastInfoEnd --></body></html>`;
const NO_HITS_BODY = `<html><body><!-- QBlastInfoBegin\nStatus=READY\nQBlastInfoEnd --></body></html>\n<!-- QBlastInfoBegin\nThereAreHits=no\nQBlastInfoEnd -->`;
const CONFLICT_BODY = `<html><body><!-- QBlastInfoBegin\nStatus=READY\nQBlastInfoEnd -->\n<!-- QBlastInfoBegin\nStatus=FAILED\nQBlastInfoEnd --></body></html>`;
const TSV_FIXTURE = "# fixture tabular\nqseqid\tsacc\tstaxids\tsscinames\tpident\tlength\tqstart\tqend\tqlen\tevalue\tbitscore\tqcovs\nq1\tNR_074666.1\t1234\tFixture organism\t97.5\t40\t1\t40\t40\t1e-50\t200\t100\n";

function realRow(overrides = {}) {
  return {
    rid: RID, status: "complete", created_at: new Date(T0).toISOString(),
    last_checked_at: null, input_hash: "b".repeat(64), result_tsv: null, ...overrides
  };
}

function envFor(db) {
  return { BLAST_DB: db, NCBI_TOOL: "fixture-tests", NCBI_EMAIL: "fixture@example.invalid" };
}

function response(body, contentType = "text/plain") {
  return new Response(body, { status: 200, headers: { "Content-Type": contentType } });
}

// Dispatches by the OFFICIAL CMD=Get parameters. Only the injected fixture is
// ever returned; the stub records which retrieval shape was requested.
function stubProvider({ statusBody = READY_BODY, json2Body = JSON2_FIXTURE_TEXT, tabularBody = TSV_FIXTURE } = {}) {
  const calls = [];
  const impl = async (url) => {
    const params = new URL(String(url)).searchParams;
    const format = params.get("FORMAT_TYPE");
    if (format === "JSON2") {
      calls.push("results-json2");
      return response(json2Body, "application/json");
    }
    if (format === "Text") {
      calls.push("results-tabular");
      return response(tabularBody, "text/plain");
    }
    calls.push("status");
    return response(statusBody, "text/html");
  };
  return { impl, calls };
}

function request(query = "?format=json&structured=1") {
  return makeGetRequest(`/api/blast/results/${RID}${query}`);
}

test("FIXTURE: structured=1 performs exactly one globally paced JSON2 CMD=Get contact", async () => {
  const { db, state } = createFakeD1([realRow()]);
  const { impl, calls } = stubProvider();
  const result = await handleResults(RID, request(), envFor(db), { now: T0, fetchImpl: impl });
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.status, "complete");
  assert.equal(body.outcome, "hits");
  assert.equal(body.mock, false);
  assert.equal(body.table, null);
  assert.equal(body.result.query.id, "fixture_query_1 16S isolate");
  assert.equal(body.result.hits.length, 3);
  assert.equal(body.tsv.includes("# derived_from: json2"), true);
  assert.equal(body.provenance.result_format, "json2");
  assert.equal(body.provenance.derived_from, "json2");
  assert.equal(body.provenance.sha256, await hashInput(JSON2_FIXTURE_TEXT));
  assert.equal(body.provenance.retrieved_at, new Date(T0).toISOString());
  assert.equal(body.provenance.database, ALLOWED_DATABASE);
  assert.equal(body.evidence.source, "persisted_canonical_status_check");
  assert.equal(body.evidence.state, "complete");
  // The prior canonical status check is persisted; this request performs only
  // one provider contact for the actual JSON2 result.
  assert.deepEqual(calls, ["results-json2"]);
  // RAW JSON2 is cached, not the derived TSV.
  assert.equal(state.rows[0].result_tsv, JSON2_FIXTURE_TEXT);
});

test("FIXTURE: a single JSON2 CMD=Get status page reports no-hits or status conflicts without a second call", async () => {
  const noHitsDb = createFakeD1([realRow()]).db;
  const noHitsFetch = stubProvider({ json2Body: NO_HITS_BODY });
  const noHits = await handleResults(RID, request(), envFor(noHitsDb), { now: T0, fetchImpl: noHitsFetch.impl });
  assert.equal(noHits.status, 200);
  const noHitsBody = await noHits.json();
  assert.equal(noHitsBody.outcome, "no_hits");
  assert.equal(noHitsBody.tsv, null);
  assert.deepEqual(noHitsFetch.calls, ["results-json2"], "the status page is parsed from the only CMD=Get contact");

  const conflictDb = createFakeD1([realRow()]).db;
  const conflictFetch = stubProvider({ json2Body: CONFLICT_BODY });
  const conflict = await handleResults(RID, request(), envFor(conflictDb), { now: T0, fetchImpl: conflictFetch.impl });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).state, "status_conflict");
  assert.deepEqual(conflictFetch.calls, ["results-json2"]);
});

test("FIXTURE: a QBlastInfo status returned by results is persisted without a second NCBI request", async () => {
  const waitingDb = createFakeD1([realRow()]).db;
  const waitingBody = "<!-- QBlastInfoBegin\\nStatus=WAITING\\nQBlastInfoEnd -->";
  const waitingFetch = stubProvider({ json2Body: waitingBody });
  const waiting = await handleResults(RID, request(), envFor(waitingDb), { now: T0, fetchImpl: waitingFetch.impl });
  assert.equal(waiting.status, 409);
  assert.equal((await waiting.json()).state, "queued");
  const stored = await waitingDb.prepare("SELECT rid, status, last_checked_at FROM blast_requests WHERE rid = ?")
    .bind(RID).first();
  assert.equal(stored.status, "queued");
  assert.equal(stored.last_checked_at, new Date(T0).toISOString());
  assert.deepEqual(waitingFetch.calls, ["results-json2"]);

  const noHitsDb = createFakeD1([realRow()]).db;
  const noHitsFetch = stubProvider({ json2Body: JSON2_NO_HITS_FIXTURE_TEXT });
  const noHits = await handleResults(RID, request(), envFor(noHitsDb), { now: T0, fetchImpl: noHitsFetch.impl });
  assert.equal(noHits.status, 200);
  assert.equal((await noHits.json()).outcome, "no_hits");
  const noHitsStored = await noHitsDb.prepare("SELECT status FROM blast_requests WHERE rid = ?").bind(RID).first();
  assert.equal(noHitsStored.status, "complete");
  assert.deepEqual(noHitsFetch.calls, ["results-json2"]);
});

test("FIXTURE: results requests share the global ten-second contact slot and cached reloads do not consume it", async () => {
  const { db } = createFakeD1([realRow()]);
  const { impl, calls } = stubProvider();
  const first = await handleResults(RID, request(), envFor(db), { now: T0, fetchImpl: impl });
  assert.equal(first.status, 200);
  assert.deepEqual(calls, ["results-json2"]);

  const blocked = await handleResults(RID, request(), envFor(db), { now: T0 + 1000, fetchImpl: impl });
  assert.equal(blocked.status, 429);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.code, "ncbi_contact_throttled");
  assert.equal(blockedBody.command, "Get");
  assert.equal(blocked.headers.get("Retry-After"), "9");
  assert.deepEqual(calls, ["results-json2"], "throttled calls never reach the provider");

  const cached = await handleResults(
    RID, request("?format=json&structured=1&cached=1"), envFor(db), { now: T0 + 1001,
      fetchImpl: async () => { throw new Error("cached retrieval must not contact NCBI"); } }
  );
  assert.equal(cached.status, 200);
  assert.equal((await cached.json()).cached, true);
});

test("FIXTURE: malformed JSON2 is rejected without fabricating a table", async () => {
  const { db } = createFakeD1([realRow()]);
  const { impl } = stubProvider({ json2Body: "<html>not json2</html>" });
  const result = await handleResults(RID, request(), envFor(db), { now: T0, fetchImpl: impl });
  assert.equal(result.status, 502);
  const body = await result.json();
  assert.equal(body.table, null);
  assert.equal(body.tsv, undefined);
  assert.match(body.message, /no result was fabricated/i);
});

test("FIXTURE: cached=1 serves the raw JSON2 with zero provider fetches and a null retrieval time", async () => {
  const { db, state } = createFakeD1([realRow({ result_tsv: JSON2_FIXTURE_TEXT })]);
  const neverFetch = async () => { throw new Error("cached mode must not fetch"); };
  const result = await handleResults(
    RID, request("?format=json&structured=1&cached=1"), envFor(db), { now: T0, fetchImpl: neverFetch }
  );
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.cached, true);
  assert.equal(body.result.hits.length, 3);
  assert.equal(body.tsv.includes("# derived_from: json2"), true);
  assert.equal(body.provenance.cached, true);
  assert.equal(body.provenance.retrieved_at, null);
  assert.equal(
    body.provenance.warnings.some((warning) => /without a fresh NCBI fetch/.test(warning)),
    true
  );
  assert.equal(state.rows[0].result_tsv, JSON2_FIXTURE_TEXT, "cached mode never overwrites the cache");
});

test("FIXTURE: cached JSON2 no-hits is typed no_hits with zero provider fetches", async () => {
  const { db } = createFakeD1([realRow({ result_tsv: JSON2_NO_HITS_FIXTURE_TEXT })]);
  const neverFetch = async () => { throw new Error("cached mode must not fetch"); };
  const result = await handleResults(
    RID, request("?format=json&structured=1&cached=1"), envFor(db), { now: T0, fetchImpl: neverFetch }
  );
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.outcome, "no_hits");
  assert.equal(body.status, "no_hits");
  assert.equal(body.state, "no_hits");
  assert.equal(body.tsv, null);
  assert.equal(body.table, null);
  assert.equal(body.cached, true);
  assert.equal(body.provenance.outcome, "no_hits");
  assert.equal(body.provenance.cached, true);
  assert.equal(body.provenance.retrieved_at, null);
  assert.equal(
    body.provenance.warnings.some((warning) => /ThereAreHits=no/.test(warning)),
    true
  );
});

test("FIXTURE: cached=1 serves a cached tabular body verbatim with no fetch", async () => {
  const { db } = createFakeD1([realRow({ result_tsv: TSV_FIXTURE })]);
  const neverFetch = async () => { throw new Error("cached mode must not fetch"); };
  const result = await handleResults(
    RID, request("?format=json&cached=1"), envFor(db), { now: T0, fetchImpl: neverFetch }
  );
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.cached, true);
  assert.equal(body.tsv, TSV_FIXTURE);
  assert.equal(body.result, undefined);
  assert.equal(body.provenance.retrieved_at, null);
  assert.equal(body.provenance.result_format, "tabular");
});

test("FIXTURE: default path is unchanged when structured=1 is given without format=json", async () => {
  const { db } = createFakeD1([realRow()]);
  const { impl, calls } = stubProvider();
  const plainJsonRequest = makeGetRequest(
    `/api/blast/results/${RID}?structured=1`, { Accept: "application/json" }
  );
  const result = await handleResults(RID, plainJsonRequest, envFor(db), { now: T0, fetchImpl: impl });
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.tsv, TSV_FIXTURE);
  assert.equal(body.result, undefined);
  assert.deepEqual(calls, ["results-tabular"]);
});

test("FIXTURE: structured no-hit JSON2 body is a typed no_hits outcome", async () => {
  const { db } = createFakeD1([realRow()]);
  const { impl } = stubProvider({ json2Body: JSON2_NO_HITS_FIXTURE_TEXT });
  const result = await handleResults(RID, request(), envFor(db), { now: T0, fetchImpl: impl });
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.outcome, "no_hits");
  assert.equal(body.tsv, null);
  assert.equal(body.result, undefined);
});

// -------------------------------------------------- actual NCBI JSON2 ZIP

function json2WithQueryId(queryId) {
  const document = JSON.parse(NCBI_JSON2_FIXTURE_TEXT);
  document.BlastOutput2.report.results.search.query_id = queryId;
  return JSON.stringify(document);
}

function ncbiJson2Zip(output = NCBI_JSON2_FIXTURE_TEXT, extraEntries = {}) {
  return zipSync({
    "HGSVZW3K014_0.json": strToU8(JSON.stringify({ rid: "HGSVZW3K014", metadata: true })),
    "HGSVZW3K014_1.json": strToU8(output),
    ...extraEntries
  });
}

test("FIXTURE: fetchUpstreamJson2 accepts plain BlastOutput2 JSON and returns transport unchanged", async () => {
  const calls = [];
  const upstream = await fetchUpstreamJson2("https://example.invalid/json2", {
    fetchImpl: async (url) => {
      calls.push(String(url));
      return response(NCBI_JSON2_FIXTURE_TEXT, "application/json");
    }
  });
  assert.deepEqual(upstream, {
    ok: true,
    httpStatus: 200,
    contentType: "application/json",
    body: NCBI_JSON2_FIXTURE_TEXT,
    errorCode: null
  });
  assert.equal(calls.length, 1);
});

test("FIXTURE: JSON2 transport preserves canonical QBlastInfo status pages for single-contact classification", async () => {
  const upstream = await fetchUpstreamJson2("https://example.invalid/json2", {
    fetchImpl: async () => response(CONFLICT_BODY, "text/html")
  });
  assert.equal(upstream.ok, true);
  assert.equal(upstream.contentType, "text/html");
  assert.equal(upstream.body, CONFLICT_BODY);
  assert.match(upstream.body, /QBlastInfoBegin/);
});

test("FIXTURE: fetchUpstreamJson2 unwraps NCBI ZIP _0 + _1 without synthesizing", async () => {
  const zip = ncbiJson2Zip();
  const upstream = await fetchUpstreamJson2("https://example.invalid/json2", {
    fetchImpl: async () => response(zip, "application/zip")
  });
  assert.equal(upstream.ok, true);
  assert.equal(upstream.httpStatus, 200);
  assert.equal(upstream.contentType, "application/zip", "transport content type is reported honestly");
  assert.equal(upstream.errorCode, null);
  assert.equal(upstream.body, NCBI_JSON2_FIXTURE_TEXT);
  assert.equal(JSON.parse(upstream.body).BlastOutput2.report.results.search.hits.length, 1);
});

test("FIXTURE: fetchUpstreamJson2 prefers a valid _1 output over other JSON2 entries", async () => {
  const zip = zipSync({
    "RID_0.json": strToU8(JSON.stringify({ metadata: true })),
    "RID_2.json": strToU8(json2WithQueryId("second_output")),
    "RID_1.json": strToU8(json2WithQueryId("preferred_output")),
    "notes.txt": strToU8("not JSON")
  });
  const upstream = await fetchUpstreamJson2("https://example.invalid/json2", {
    fetchImpl: async () => response(zip, "application/zip")
  });
  assert.equal(JSON.parse(upstream.body).BlastOutput2.report.results.search.query_id, "preferred_output");
});

test("FIXTURE: fetchUpstreamJson2 leaves malformed ZIP, empty and non-BlastOutput2 bodies rejected without output", async () => {
  for (const [label, body] of [
    ["malformed zip", strToU8("PK not a real zip")],
    ["empty", new Uint8Array()],
    ["no BlastOutput2 zip", zipSync({ "RID_0.json": strToU8("{}"), "RID_1.json": strToU8(JSON.stringify({ hello: "world" })) })],
    ["plain non BlastOutput2", strToU8(JSON.stringify({ hello: "world" }))],
    ["malformed plain JSON", strToU8("{ nope")]
  ]) {
    const upstream = await fetchUpstreamJson2("https://example.invalid/json2", {
      fetchImpl: async () => response(body, "application/zip")
    });
    assert.equal(upstream.ok, true, `${label}: transport remains ok`);
    assert.equal(upstream.body, "", `${label}: no malformed/fabricated output`);
    assert.equal(upstream.errorCode, null, label);
  }
});

test("FIXTURE: handleResults structured=1 canonical READY + NCBI ZIP _1 returns hits/tsv/provenance, caches raw JSON2, one status + one result", async () => {
  const { db, state } = createFakeD1([realRow()]);
  const zip = ncbiJson2Zip();
  const calls = [];
  const impl = async (url) => {
    const params = new URL(String(url)).searchParams;
    if (params.get("FORMAT_TYPE") === "JSON2") {
      calls.push("results-json2");
      return response(zip, "application/zip");
    }
    if (params.get("FORMAT_TYPE") === "Text") {
      calls.push("results-tabular");
      return response(TSV_FIXTURE, "text/plain");
    }
    calls.push("status");
    return response(READY_BODY, "text/html");
  };

  const result = await handleResults(RID, request(), envFor(db), { now: T0, fetchImpl: impl });
  assert.equal(result.status, 200, await result.clone().text());
  const body = await result.json();
  const extractedRaw = NCBI_JSON2_FIXTURE_TEXT;
  const sha256 = await hashInput(extractedRaw);

  assert.equal(body.status, "complete");
  assert.equal(body.outcome, "hits");
  assert.equal(body.result.hits.length, 1);
  assert.equal(body.result.hits[0].organism, "Francisella tularensis subsp. mediasiatica");
  assert.equal(body.result.hits[0].length, 1524);
  assert.equal(body.result.hits[0].hsps[0].nident, 1450);
  assert.equal(body.result.hits[0].hsps[0].identity, 100);
  assert.match(body.tsv, /# derived_from: json2/);
  assert.match(body.tsv, /Francisella tularensis subsp\. mediasiatica/);
  assert.match(body.tsv, /\t100\t1450\t1\t1450\t1450\t0\t2678\.76\t100\n/);
  assert.equal(body.provenance.result_format, "json2");
  assert.equal(body.provenance.derived_from, "json2");
  assert.equal(body.provenance.sha256, sha256);
  assert.equal(body.provenance.retrieved_at, new Date(T0).toISOString());
  assert.deepEqual(calls, ["status", "results-json2"], "no extra status/results calls");

  assert.equal(state.rows[0].result_tsv, extractedRaw, "cached raw JSON2 is exactly extracted _1 content");
  assert.equal(state.rows[0].status, "complete");
  const cacheWrites = state.calls.filter((call) => call.sql === SQL.cacheResults);
  assert.equal(cacheWrites.length, 1);
  assert.equal(cacheWrites[0].values[0], extractedRaw);
  assert.equal(cacheWrites[0].values[0].includes("PK"), false);

  const retrievalAudit = state.auditEvents.find((event) => event.action === BLAST_RETRIEVAL_ACTION);
  assert.ok(retrievalAudit, "blast_result_retrieval audit is recorded");
  const detail = JSON.parse(retrievalAudit.detail_json);
  assert.equal(detail.rid, RID);
  assert.equal(detail.sha256, sha256);
  assert.equal(detail.result_format, "json2");
  assert.equal(retrievalAudit.target, RID);
});

test("FIXTURE: malformed NCBI ZIP is 502 with no table, no cache and no result fabrication", async () => {
  const { db, state } = createFakeD1([realRow({ result_tsv: null })]);
  const calls = [];
  const impl = async (url) => {
    const params = new URL(String(url)).searchParams;
    if (params.get("FORMAT_TYPE") === "JSON2") {
      calls.push("results-json2");
      return response(strToU8("PK malformed zip"), "application/zip");
    }
    calls.push("status");
    return response(READY_BODY, "text/html");
  };

  const result = await handleResults(RID, request(), envFor(db), { now: T0, fetchImpl: impl });
  assert.equal(result.status, 502);
  const body = await result.json();
  assert.equal(body.table, null);
  assert.equal(body.tsv, undefined);
  assert.equal(body.result, undefined);
  assert.match(body.message, /no result was fabricated/i);
  assert.deepEqual(calls, ["status", "results-json2"]);

  assert.equal(state.rows[0].result_tsv, null, "result_tsv is not populated or marked complete");
  assert.equal(state.rows[0].result_tsv?.trim?.() ?? "", "");
  assert.equal(state.calls.some((call) => call.sql === SQL.cacheResults), false);
  assert.equal(state.auditEvents.some((event) => event.action === BLAST_RETRIEVAL_ACTION), false);
  assert.equal(state.auditEvents.some((event) => JSON.parse(event.detail_json ?? "{}").result === true), false);
});
