// M7.13 OFFLINE BROWSER TESTS. Real Chromium renders protein.html and
// history.html with fetch() fully stubbed. The evidence payload comes from the
// SERVER handlers with provider calls stubbed from saved GENUINE fixtures; no
// browser page talks to EBI/UniProt and no live provider call is made.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import { handleAnnotate } from "../functions/api/protein/workflow.js";
import { handleGetRecovery } from "../functions/api/ai/runs/[id]/recovery.js";
import { SQL } from "../functions/api/ai/_lib.js";
import { createFetch } from "../worker.js";
import { createFakeD1AI, mockAIEnv } from "./helpers/fake-d1.mjs";
import { humanSession, attachHumanSession } from "./helpers/human-session.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROTEIN_PAGE = "file://" + resolve(HERE, "../public/protein.html").replace(/\\/g, "/");
const HISTORY_PAGE = "file://" + resolve(HERE, "../public/history.html").replace(/\\/g, "/");
const FIX = new URL("./fixtures/m7_13_protein/", import.meta.url);
const fasta = readFileSync(new URL("P04637.fasta", FIX), "utf8");
const matches = JSON.parse(readFileSync(new URL("matches-P04637.json", FIX), "utf8"));
const proteinMeta = JSON.parse(readFileSync(new URL("interpro-protein-P04637.json", FIX), "utf8"));

let browser;
let context;
const errors = [];

function ids() {
  let counter = 1;
  return (kind) => `${kind}_${(counter++).toString(16).padStart(16, "0")}`;
}

async function genuineServerRun() {
  const { db } = createFakeD1AI();
  const env = mockAIEnv(db);
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.includes("/matches/api/matches/")) return new Response(JSON.stringify(matches));
    if (value.includes("/entry/interpro/IPR")) {
      return new Response(JSON.stringify({ metadata: { go_terms: proteinMeta.metadata.go_terms } }));
    }
    return new Response("{}", { status: 404 });
  };
  const request = new Request("https://worker.example.test/api/ai/workflows/protein/annotate", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "fasta", fasta_text: fasta })
  });
  const body = await (await handleAnnotate(request, env, { fetchImpl, idFactory: ids() })).json();
  const routerEnv = { AI_DB: db, BLAST_DB: db, AI_AGENT_TOKEN: "fixture-agent-token" };
  const owner = await humanSession(routerEnv, { origin: "https://worker.example.test", label: "protein-owner" });
  // Protein runs are owned through the authoritative job -> plan -> request ->
  // dataset chain, never through a microbiome ownership row.
  const hex = /^job_([0-9a-f]{16})$/.exec(body.run_id)?.[1];
  if (hex) {
    await db.prepare(SQL.insertWorkspaceDataset).bind(`ds_${hex}`, null, "protein-run-input.fasta",
      "0".repeat(64), 0, "text/plain", null, null, "2026-11-29T00:00:00.000Z", "fasta",
      "protein-run", "validated", null, "2026-11-29T00:00:00.000Z", owner.owner, 0).run();
    await db.prepare(SQL.insertRequest).bind(`req_${hex}`, null, `ds_${hex}`, "fixture request",
      "protein-annotation", 1, "2026-11-29T00:00:00.000Z").run();
  }
  const ownedRequest = await attachHumanSession(routerEnv,
    new Request(`https://worker.example.test/api/ai/runs/${body.run_id}`),
    { origin: "https://worker.example.test" });
  const runRow = await (await createFetch()(ownedRequest, routerEnv, null)).json();
  const recovery = await (await handleGetRecovery(
    new Request(`https://worker.example.test/api/ai/runs/${body.run_id}/recovery`), env, body.run_id)).json();
  return { body, runRow, recovery };
}

async function installStubs(server, { routeBConfigured = false, pollThrottle = false } = {}) {
  await context.addInitScript(({ payload, run, recovered, runId, routeBConfigured, pollThrottle }) => {
    window.__calls = [];
    window.__proteinStatusCalls = 0;
    window.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : (input?.url ?? String(input));
      window.__calls.push({ url, method: init.method ?? "GET", body: init.body ?? null });
      let data = null;
      if (url.includes("/api/ai/workflows/protein/plan")) {
        data = { workflow_type: "protein", input: { mode: "fasta", md5: payload.input.md5,
          sequences: payload.input.sequences }, plan: { route_availability: {
            precomputed: { available: true, label: "precomputed_reference_annotation" },
            iprscan6: {
              available: routeBConfigured,
              readiness_state: routeBConfigured ? "configured_not_live_verified" : "unavailable_no_contact_email",
              contact_email_configured: routeBConfigured,
              provider_reachability_verified: false,
              readiness_note: routeBConfigured
                ? "A server-side contact email is configured. EBI InterProScan reachability has not been tested."
                : null,
              reason: routeBConfigured ? null : "route_b_unavailable_no_contact_email: no contact email configured."
            }
          } } };
      } else if (url.includes("/api/ai/workflows/protein/annotate")) {
        data = pollThrottle ? {
          ...payload, status: "running", route_label: "executed_interproscan6_analysis",
          provider_job_id: "iprscan6-fixture-job", poll_after_ms: 5000, max_polls: 24
        } : payload;
        if (pollThrottle) return new Response(JSON.stringify(data), { status: 202,
          headers: { "Content-Type": "application/json" } });
      } else if (url.includes("/api/ai/workflows/protein/status?run_id=") && pollThrottle) {
        window.__proteinStatusCalls += 1;
        if (window.__proteinStatusCalls === 1) {
          return new Response(JSON.stringify({
            error: "Status was checked too recently; no provider request was sent.",
            error_code: "protein_poll_throttled",
            reason: "poll_interval",
            provider_request_sent: false,
            retry_after_seconds: 1,
            poll_after_ms: 1000,
            max_polls: 24,
            poll_window_seconds: 600
          }), { status: 429, headers: {
            "Content-Type": "application/json", "Retry-After": "1"
          } });
        }
        data = {
          workflow_type: "protein", run_id: runId, status: "running", state: "QUEUED",
          provider_job_id: "iprscan6-fixture-job", poll_after_ms: 5000, max_polls: 24
        };
      } else if (url.includes(`/api/ai/runs/${runId}/recovery`)) data = recovered;
      else if (url.includes(`/api/ai/runs/${runId}`)) data = run;
      else if (url.includes("/api/assistant/chat")) data = { reply: "Plain-language phrasing, unverified." };
      else throw new Error(`OFFLINE E2E STUB: unexpected request ${url}`);
      return new Response(JSON.stringify(data), { status: 200,
        headers: { "Content-Type": "application/json" } });
    };
  }, { payload: server.body, run: server.runRow, recovered: server.recovery,
    runId: server.body.run_id, routeBConfigured, pollThrottle });
}

before(async () => {
  browser = await chromium.launch({ headless: true, args: ["--allow-file-access-from-files"] });
});

after(async () => {
  await browser?.close();
});

test("PAGE: nav, fail-closed input validation and no external call on load", async () => {
  const contextLocal = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await contextLocal.addInitScript(() => {
    window.__calls = [];
    window.fetch = async (input) => {
      const url = typeof input === "string" ? input : (input?.url ?? String(input));
      window.__calls.push(url);
      throw new Error(`OFFLINE_E2E_STUB: ${url}`);
    };
  });
  const page = await contextLocal.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(PROTEIN_PAGE);
  assert.equal(await page.locator("#primary-nav a[href='protein.html']").count(), 1);
  assert.equal(await page.locator("#protein-viewer svg").count(), 0);
  assert.equal(await page.locator("#protein-annotate").isDisabled(), true);
  await page.fill("#protein-fasta-text", ">16s\nACGTACGTACGTACGTACGTACGTACGTACGTACGTACGT");
  assert.match(await page.locator("#protein-validation").innerText(), /nucleotide/i);
  await page.fill("#protein-fasta-text", ">a\nACDEFGHIKLMNPQRSTVWYACDEFGHIKLMNPQRSTVWY\n>a\nMEEPQSDPSVEPPLSQETFSDLWKLLPENNVL");
  assert.match(await page.locator("#protein-validation").innerText(), /Duplicate FASTA identifier/);
  const calls = await page.evaluate(() => window.__calls);
  assert.deepEqual(calls, [], "no provider or API call on load or during validation");
  await contextLocal.close();
});

test("PAGE: genuine evidence renders viewer, table, report, exports and detail on selection", async () => {
  const server = await genuineServerRun();
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installStubs(server);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(PROTEIN_PAGE);
  await page.fill("#protein-fasta-text", fasta);
  assert.equal(await page.locator("#protein-annotate").isEnabled(), true, `valid protein input enables the single Run action: ${await page.locator("#protein-validation").innerText()}`);
  assert.equal(await page.locator('input[name="protein-route"][value="iprscan6"]').isDisabled(), true);
  await page.click("#protein-annotate");
  await page.waitForSelector("#protein-evidence:not([hidden])");
  assert.equal(await page.locator("#protein-viewer svg rect.pv-block").count() > 20, true);
  assert.ok(await page.locator("#protein-annotations tbody tr").count() >= 32,
    "one row per genuine location (32 matches can carry more than 32 locations)");
  assert.equal(await page.locator("#protein-report section").count(), 10);
  assert.match(await page.locator("#protein-interpretation").innerText(), /precomputed_reference_annotation/);
  assert.match(await page.locator("#protein-interpretation").innerText(), /not proof of function/);
  assert.equal(await page.locator("#protein-downloads button").count(), 7);
  // Select the Pfam DNA-binding domain from the table and verify real details.
  const pfamRow = page.locator("#protein-annotations tbody tr", { hasText: "PF00870" }).first();
  await pfamRow.click();
  assert.match(await page.locator("#protein-detail").innerText(), /100–288/);
  assert.match(await page.locator("#protein-detail").innerText(), /Pfam 39\.0/);
  assert.match(await page.locator("#protein-detail").innerText(), /IPR011615/);
  // Downloads compute a checksum against the stored artifact and report errors.
  await page.locator("#protein-downloads button").first().click();
  assert.match(await page.locator("#protein-checksums").innerText(), /SHA-256 MATCHES/);
  // Optional AI phrasing is opt-in and carries only deterministic context.
  await page.click("#protein-ai-optin");
  await page.waitForFunction(() => document.getElementById("protein-ai-phrasing").hidden === false);
  const chatCall = (await page.evaluate(() => window.__calls)).filter((call) => call.url.includes("/api/assistant/chat"));
  assert.equal(chatCall.length, 1);
  assert.equal(chatCall[0].body.includes(fasta), false, "no FASTA in the assistant message");
  assert.equal(chatCall[0].body.includes("protein"), true);
  assert.match(await page.locator("#protein-ai-status").innerText(), /unverified/);
  const external = (await page.evaluate(() => window.__calls))
    .filter((call) => /ebi\.ac\.uk|uniprot\.org/.test(call.url));
  assert.deepEqual(external, [], "zero browser-side external calls");
  await page.close();
  await context.close();
});

test("PAGE: InterProScan contact configuration is not presented as live provider verification", async () => {
  const server = await genuineServerRun();
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installStubs(server, { routeBConfigured: true });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(PROTEIN_PAGE);
  await page.fill("#protein-fasta-text", fasta);
  // Prepare route availability through the hidden legacy helper only for this test;
  // public visitors use the visible Run button, which performs the same check automatically.
  await page.evaluate(() => document.getElementById("protein-plan").click());
  await page.waitForFunction(() => !document.querySelector('input[name="protein-route"][value="iprscan6"]').disabled);
  const routeB = page.locator('input[name="protein-route"][value="iprscan6"]');
  assert.equal(await routeB.isDisabled(), false, "configured Route B remains selectable");
  assert.match(await page.locator("#protein-route-note").innerText(), /configured but not live-verified/i);
  assert.match(await page.locator("#protein-route-note").innerText(), /reachability has not been tested/i);
  await routeB.check();
  assert.equal(await page.locator("#protein-route-confirm-group").isHidden(), true,
    "there is no second confirmation step in the public flow");
  assert.equal(await page.locator("#protein-annotate").isEnabled(), true);
  await page.click("#protein-annotate");
  await page.waitForSelector("#protein-evidence:not([hidden])");
  const calls = await page.evaluate(() => window.__calls);
  const annotate = calls.filter((call) => call.url.includes("/api/ai/workflows/protein/annotate"));
  assert.equal(annotate.length, 1);
  assert.equal(JSON.parse(annotate[0].body).confirm, true,
    "the single Run click supplies one-time Route B consent");
  assert.deepEqual(calls.filter((call) => call.url.includes("ebi.ac.uk") || call.url.includes("uniprot.org")), [],
    "the browser does not contact external providers");
  await page.close();
  await context.close();
});

test("PAGE: typed poll throttle waits Retry-After and performs one safe status retry", async () => {
  const server = await genuineServerRun();
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await installStubs(server, { routeBConfigured: true, pollThrottle: true });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.clock.install();
  await page.goto(PROTEIN_PAGE);
  await page.fill("#protein-fasta-text", fasta);
  await page.evaluate(() => document.getElementById("protein-plan").click());
  await page.waitForFunction(() => !document.querySelector('input[name="protein-route"][value="iprscan6"]').disabled);
  await page.locator('input[name="protein-route"][value="iprscan6"]').check();
  await page.click("#protein-annotate");
  await page.waitForFunction(() => document.getElementById("protein-poll-note")?.textContent.includes("server permits at most"));

  await page.clock.fastForward(5000);
  await page.waitForFunction(() => window.__proteinStatusCalls === 1);
  assert.match(await page.locator("#protein-status").innerText(), /server-paced.*retrying in 1 seconds/i);
  const callsAfterThrottle = await page.evaluate(() => window.__calls
    .filter((call) => call.url.includes("/api/ai/workflows/protein/status?run_id=")).length);
  assert.equal(callsAfterThrottle, 1);

  await page.clock.fastForward(1000);
  await page.waitForFunction(() => window.__proteinStatusCalls === 2);
  assert.match(await page.locator("#protein-status").innerText(), /InterProScan state: QUEUED/i);
  const calls = await page.evaluate(() => window.__calls);
  assert.equal(calls.filter((call) => call.url.includes("/api/ai/workflows/protein/status?run_id=")).length, 2,
    "the browser makes exactly one retry after the typed no-egress 429");
  assert.equal(calls.filter((call) => call.url.includes("/api/ai/workflows/protein/annotate")).length, 1,
    "poll retry never resubmits the annotation job");
  assert.deepEqual(calls.filter((call) => /ebi\.ac\.uk|uniprot\.org/.test(call.url)), [],
    "the browser does not contact InterProScan or UniProt directly");
  await page.close();
  await context.close();
});

test("PAGE: artifact export emits a real download; object URL revoked asynchronously", async () => {
  const server = await genuineServerRun();
  context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await installStubs(server);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(PROTEIN_PAGE);
  await page.fill("#protein-fasta-text", fasta);
  await page.click("#protein-annotate");
  await page.waitForSelector("#protein-evidence:not([hidden])");
  assert.ok(await page.locator("#protein-downloads button").count() >= 1, "at least one stored artifact is offered");
  // Track revocation timing without changing behaviour.
  await page.evaluate(() => {
    window.__revoked = [];
    const original = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url) => { window.__revoked.push(url); return original(url); };
  });
  const downloadPromise = page.waitForEvent("download");
  await page.locator("#protein-downloads button").first().click();
  const download = await downloadPromise;
  // A genuine, non-empty artifact file is emitted...
  assert.ok(download.suggestedFilename(), "download has a filename");
  // ...checksum against the stored artifact is still verified...
  assert.match(await page.locator("#protein-checksums").innerText(), /SHA-256 MATCHES/);
  // ...object URL is NOT revoked synchronously during the click (would abort
  // the download in some browsers); revocation is deferred.
  assert.equal(await page.evaluate(() => window.__revoked.length), 0,
    "revokeObjectURL must not run synchronously inside click");
  await page.waitForFunction(() => window.__revoked.length >= 1, null, { timeout: 5000 });
  // No leftover anchor element appended to the document body.
  assert.equal(await page.evaluate(() => document.body.querySelectorAll("a[download]").length), 0);
  await page.close();
  await context.close();
});

test("HISTORY: protein filter and reopen render from server recovery, not browser memory", async () => {
  const server = await genuineServerRun();
  context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await installStubs(server);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(HISTORY_PAGE);
  await page.evaluate(({ runId, md5 }) => {
    localStorage.setItem("sbio.research-history.v1", JSON.stringify([{
      run_id: runId, workflow_type: "protein", status: "completed",
      title: "Protein annotation — P04637", sequence_ids: ["sp|P04637|P53_HUMAN"],
      protein_md5: md5, created_at: new Date().toISOString(), completed_at: new Date().toISOString(),
      history_id: null, plan_id: null, workspace_run_id: null, provider_job_ids: [],
      resume: { provider_job_id: null, iqtree_provider_job_id: null, history_id: null }
    }]));
  }, { runId: server.body.run_id, md5: server.body.input.md5 });
  await page.reload();
  await page.click('[data-history-filter="protein"]');
  assert.equal(await page.locator("#history-list .history-entry").count(), 1);
  await page.locator("#history-list .history-entry").first().click();
  await page.waitForSelector("#history-detail:not([hidden])");
  assert.equal(await page.locator("#history-protein-viewer svg rect.pv-block").count() > 20, true);
  assert.match(await page.locator("#history-protein-input").innerText(), />sp\|P04637/);
  assert.match(await page.locator("#history-protein-go").innerText(), /GO:0003677/);
  assert.match(await page.locator("#history-protein-go").innerText(), /not reported by the source/);
  assert.equal(await page.locator("#history-protein-features li").count() > 20, true);
  const recoveryCalls = (await page.evaluate(() => window.__calls)).filter((call) => call.url.includes("/recovery"));
  assert.equal(recoveryCalls.length, 1);
  await page.close();
  await context.close();
});

test("LAYOUT: protein and history pages do not overflow at 768px", async () => {
  for (const url of [PROTEIN_PAGE, HISTORY_PAGE]) {
    const local = await browser.newContext({ viewport: { width: 768, height: 1024 } });
    const page = await local.newPage();
    await page.goto(url);
    const overflow = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `${url} overflow ${overflow}px`);
    assert.ok(await page.locator("#primary-nav a").count() >= 5);
    assert.equal(await page.locator("#primary-nav a[href="+"'workspace.html'"+"]").count(), 0);
    await page.close();
    await local.close();
  }
});

test("ALL BROWSER PAGES: no uncaught errors from the new modules", () => {
  assert.deepEqual(errors, []);
});
