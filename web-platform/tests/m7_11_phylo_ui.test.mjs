// M7.11 OFFLINE BROWSER TESTS — fixture-based, labelled, no live provider.
// Every fetch() is stubbed before page scripts run. The run response below is a
// FIXTURE, never presented by the page as a fresh scientific result.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { chromium } from "playwright";

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = "file://" + resolve(HERE, "../public/phylo.html").replace(/\\/g, "/");
const FASTA = ">taxon_a\nACGTACGTACG\n>taxon_b\nACGTACGTTCG\n>taxon_c\nACGTTCGTACG\n";
const ALIGNMENT = ">taxon_a\nACGT-ACGTACG\n>taxon_b\nACGTACGTTCGT\n>taxon_c\nACGTTCGTACGT\n";
const NEWICK = "(taxon_a:0.1,(taxon_b:0.2,taxon_c:0.3)95/87:0.4);";
const MAFFT_ID = "toolshed.g2.bx.psu.edu/repos/rnateam/mafft/rbc_mafft/7.526+galaxy2";
const IQTREE_ID = "toolshed.g2.bx.psu.edu/repos/iuc/iqtree/iqtree/3.1.4+galaxy1";
const RUN_RESPONSE = Object.freeze({
  run_id: "run_0000000000000001", plan_id: "plan_0000000000000001", input_sha256: "a".repeat(64),
  workflow_completed: true,
  validation: { status: "pass", retrieval_errors: [],
    alignment: { valid: true }, tree: { valid: true } },
  job_ids: { galaxy_iqtree: "job_0000000000000003" }, history_id: "11ac94870d0bb33adfdcc31d5164dd84",
  tool_versions: { mafft: "7.526+galaxy2", iqtree: "3.1.4+galaxy1" },
  provenance: [
    { step_id: "upload_input", status: "succeeded", tool_id: "upload1", finished_at: "2026-11-26T12:00:00.000Z" },
    { step_id: "galaxy_mafft", status: "succeeded", tool_id: MAFFT_ID, tool_version: "7.526+galaxy2" },
    { step_id: "galaxy_iqtree", status: "succeeded", tool_id: IQTREE_ID, tool_version: "3.1.4+galaxy1" }
  ],
  tree_newick: NEWICK, alignment_text: ALIGNMENT,
  metrics: {
    alignment: { sequence_count: 3, alignment_length: 12, gap_count: 1, conserved_columns: 4, variable_columns: 8 },
    tree: { tip_count: 3, internal_node_count: 2, support_value_count: 1,
      branch_length_valid: true, branch_lengths_complete: true,
      branch_lengths: { invalid_count: 0 },
      rooting: { status: "unknown", basis: "No outgroup was declared; biological rooting cannot be established from Newick text alone." } }
  },
  retrieval: { files: [], errors: [] },
  reopen: { ai_run_url: "/api/ai/runs/job_0000000000000003", workspace_run_url: "/api/workspace/runs/run_0000000000000001",
    ai_run_id: "job_0000000000000003", workspace_persisted: true, plan_id: "plan_0000000000000001" }
});

let browser;

before(async () => {
  browser = await chromium.launch({ headless: true, args: ["--allow-file-access-from-files"] });
});

after(async () => { await browser?.close(); });

async function openPage(runResponse = RUN_RESPONSE, query = "") {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((fixtureRun) => {
    window.__calls = [];
    window.__downloads = [];
    window.__fixtureRun = fixtureRun;
    window.fetch = async (input, init = {}) => {
      const url = String(input);
      const body = typeof init.body === "string" ? init.body : null;
      window.__calls.push({ url, method: String(init.method ?? "GET"), body });
      const json = (value, status = 200) => new Response(JSON.stringify(value), {
        status, headers: { "Content-Type": "application/json" }
      });
      if (url.includes("/api/providers/galaxy/capabilities")) {
        return json({ capabilities: { discovery_mode: "live", tools: [
          { id: "toolshed.g2.bx.psu.edu/repos/rnateam/mafft/rbc_mafft/7.526+galaxy2", name: "MAFFT",
            description: "Multiple alignment program for amino acid or nucleotide sequences", version: "7.526+galaxy2" },
          { id: "toolshed.g2.bx.psu.edu/repos/iuc/iqtree/iqtree/3.1.4+galaxy1", name: "IQ-TREE",
            description: "Phylogenomic / evolutionary tree construction from multiple sequences", version: "3.1.4+galaxy1" }
        ] } });
      }
      if (url.includes("/api/ai/workflows/phylo/run")) return json(window.__fixtureRun);
      if (url.includes("/api/assistant/chat")) {
        return json({ reply: "Fixture-only phrasing: three taxa, one support label.", evidence_status: "unverified" });
      }
      if (url.includes("/api/ai/runs/")) return json({ run_id: "job_0000000000000003",
        validation: { status: "pass" }, artifacts: [{ name: "tree.nwk" }, { name: "alignment.fasta" }] });
      if (url.includes("/api/workspace/runs/")) return json({ run: { id: "run_0000000000000001", state: "succeeded",
        validation: { status: "pass" } } });
      return json({ error: "stub_not_found" }, 404);
    };
    URL.createObjectURL = (blob) => { window.__downloads.push(blob); return `blob:stub-${window.__downloads.length}`; };
    URL.revokeObjectURL = () => {};
  }, runResponse);
  await page.goto(PAGE + query);
  return { page, errors };
}

async function loadFasta(page, text) {
  await page.fill("#phylo-fasta-text", text);
}

test("FIXTURE UI: multi-FASTA validation, single-sequence routing and approval gate", async () => {
  const { page, errors } = await openPage();
  await loadFasta(page, ">a\nACGT\n>a\nACGT\n>b\nACGT\n");
  assert.match(await page.locator("#phylo-fasta-stats").innerText(), /Duplicate identifiers/);
  assert.equal(await page.locator("#phylo-plan").isDisabled(), true);
  await loadFasta(page, ">a\nACGTZZ\n>b\nACGT\n>c\nACGT\n");
  assert.match(await page.locator("#phylo-fasta-stats").innerText(), /non-nucleotide characters/);
  // FIXTURE: unequal RAW input lengths are expected before MAFFT — reported as
  // a neutral statistic, never an error, and the plan stays available.
  await loadFasta(page, ">a\nACGT\n>b\nACGTA\n>c\nACGT\n");
  const stats = await page.locator("#phylo-fasta-stats").innerText();
  assert.match(stats, /Unequal sequence lengths/);
  assert.match(stats, /MAFFT will align them/);
  assert.equal(await page.locator("#phylo-fasta-stats .is-invalid").count(), 0);
  assert.equal(await page.locator("#phylo-plan").isDisabled(), false);
  await loadFasta(page, ">a\nACGT\n");
  assert.equal(await page.locator("#phylo-identify-link").isVisible(), true);
  assert.match(await page.locator("#phylo-fasta-stats").innerText(), /use 16S identification/i);
  assert.equal(await page.locator("#phylo-plan").isDisabled(), true);
  await loadFasta(page, FASTA);
  assert.match(await page.locator("#phylo-fasta-stats").innerText(), /Records: 3; unique IDs: 3/);
  assert.equal(await page.locator("#phylo-plan").isEnabled(), true);
  await page.click("#phylo-plan");
  await page.waitForFunction(() => document.querySelectorAll("#phylo-plan-steps li").length === 7);
  assert.equal(await page.locator("#phylo-plan-steps li").count(), 7);
  const planText = await page.locator("#phylo-plan-steps").innerText();
  assert.match(planText, /MAFFT/);
  assert.match(planText, /IQ-TREE/);
  assert.match(planText, /exact tool id and version checked by the server after approval/i);
  assert.equal(await page.locator("#phylo-run").isDisabled(), true);
  // Plan inspection is browser-local: no capability discovery, Galaxy API call,
  // dataset upload or workflow request occurs before explicit approval.
  assert.deepEqual(await page.evaluate(() => window.__calls), []);
  await page.check("#phylo-approve-check");
  assert.equal(await page.locator("#phylo-run").isEnabled(), true);
  assert.deepEqual(await page.evaluate(() => window.__calls), []);
  assert.deepEqual(errors, []);
  await page.close();
});

test("FIXTURE UI: real tree rendering, metrics, highlights, exports and honest AI label", async () => {
  const { page, errors } = await openPage();
  await loadFasta(page, FASTA);
  await page.fill("#phylo-query-taxon", "taxon_a");
  await page.check("#phylo-reference-select input[value='taxon_b']");
  await page.click("#phylo-plan");
  await page.waitForFunction(() => document.querySelectorAll("#phylo-plan-steps li").length === 7);
  await page.check("#phylo-approve-check");
  await page.click("#phylo-run");
  await page.waitForSelector("#phylo-results:not([hidden])");
  await page.waitForSelector("#phylo-tree svg");
  assert.equal(await page.evaluate(() => window.__calls.some((item) => item.url.includes("/api/providers/galaxy/capabilities"))), false,
    "capability discovery must remain inside the server's approval-gated execution request");
  assert.equal(await page.locator("#phylo-tree svg .phylo-tip").count(), 3);
  assert.equal(await page.locator("#phylo-tree svg text", { hasText: "95/87" }).count(), 1);
  assert.match(await page.locator(".phylo-rooting").innerText(), /Rooting status: unknown/);
  assert.match(await page.locator("#phylo-metrics").innerText(), /Conserved columns[\s\S]*4/);
  assert.match(await page.locator("#phylo-metrics").innerText(), /Branch lengths valid[\s\S]*yes/);
  assert.equal(await page.locator("#phylo-tree .phylo-tip.is-query").count(), 1);
  assert.equal(await page.locator("#phylo-tree .phylo-tip.is-reference").count(), 1);
  await page.click("#phylo-tree .phylo-tip-group");
  assert.match(await page.locator(".phylo-inspector").innerText(), /taxon/);
  await page.click("button[data-action='zoom-in']");
  assert.match(await page.locator(".phylo-viewport").getAttribute("transform"), /scale\(1\.25\)/);
  assert.equal(await page.locator("#phylo-downloads button").count(), 4);
  const buttons = page.locator("#phylo-downloads button");
  for (let index = 0; index < 4; index += 1) await buttons.nth(index).click();
  const downloads = await page.evaluate(async () => Promise.all(window.__downloads.map((blob) => blob.text())));
  assert.equal(downloads.length, 4);
  assert.ok(downloads[0].includes("taxon_a:0.1"));
  assert.ok(downloads[1].includes("<svg"));
  assert.ok(downloads[2].includes(">taxon_a"));
  assert.ok(downloads[3].includes('"conserved_columns": 4'));
  // M7.12: no chat request on results render; deterministic interpretation is
  // always displayed and AI phrasing is strictly opt-in via the assistant.
  assert.match(await page.locator("#phylo-interpretation").innerText(), /retrieved alignment/i);
  assert.equal(await page.locator("#phylo-ai-phrasing").isVisible(), false);
  assert.match(await page.locator("#phylo-ai-status").innerText(), /not requested/i);
  assert.equal(await page.evaluate(() => window.__calls.some((item) => item.url.includes("/api/providers/chat"))), false);
  assert.equal(await page.evaluate(() => window.__calls.some((item) => item.url.includes("/api/assistant/chat"))), false);
  await page.click("#phylo-ai-optin");
  await page.waitForFunction(() => !document.getElementById("phylo-ai-phrasing").hidden);
  assert.match(await page.locator("#phylo-ai-status").innerText(), /AI-generated phrasing .*unverified/i);
  const chatCall = await page.evaluate(() => window.__calls.find((item) => item.url.includes("/api/assistant/chat")));
  const chatBody = JSON.parse(chatCall.body);
  assert.equal(chatBody.stream, false);
  assert.match(chatBody.message, /conserved_columns/);
  assert.doesNotMatch(chatBody.message, new RegExp(NEWICK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(chatBody.message, /ACGT-ACGTACG/);
  assert.equal(await page.evaluate(() => window.__calls.some((item) => item.url.includes("/api/providers/chat"))), false);
  await page.click("#phylo-reopen-ai");
  await page.waitForFunction(() => document.getElementById("phylo-reopen-detail").textContent.includes("artifacts:"));
  assert.match(await page.locator("#phylo-reopen-detail").innerText(), /artifacts: tree\.nwk/);
  await page.click("#phylo-reopen-workspace");
  await page.waitForFunction(() => document.getElementById("phylo-reopen-detail").textContent.includes("state succeeded"));
  assert.match(await page.locator("#phylo-reopen-detail").innerText(), /state succeeded/);
  assert.deepEqual(errors, []);
  await page.close();
});

test("FIXTURE UI: a run without a tree fails honestly and offers no tree export", async () => {
  const noTree = { ...RUN_RESPONSE, tree_newick: null, alignment_text: null,
    workflow_completed: false, validation: { status: "fail", retrieval_errors: [{ reason: "no_valid_newick_tree_retrieved" }],
      alignment: { valid: false }, tree: { valid: false } } };
  const { page, errors } = await openPage(noTree);
  await loadFasta(page, FASTA);
  await page.click("#phylo-plan");
  await page.waitForFunction(() => document.querySelectorAll("#phylo-plan-steps li").length === 7);
  await page.check("#phylo-approve-check");
  await page.click("#phylo-run");
  await page.waitForSelector("#phylo-results:not([hidden])");
  assert.equal(await page.locator("#phylo-tree svg").count(), 0);
  assert.match(await page.locator("#phylo-tree").innerText(), /No tree is available/);
  const buttons = page.locator("#phylo-downloads button");
  assert.equal(await buttons.nth(0).isDisabled(), true);
  assert.equal(await buttons.nth(1).isDisabled(), true);
  assert.match(await page.locator("#phylo-status").innerText(), /No outputs are claimed|could not produce verified results/);
  assert.deepEqual(errors, []);
  await page.close();
});

test("FIXTURE UI: negative ML length warning draws a cladogram and reports honestly", async () => {
  const negativeTree = "(taxon_a:-0.0070265625,(taxon_b:0.2,taxon_c:0.3)95/87:0.4);";
  const withWarning = {
    ...RUN_RESPONSE,
    tree_newick: negativeTree,
    workflow_completed: true,
    validation: { ...RUN_RESPONSE.validation, status: "pass_with_warnings",
      warnings: ["tree_negative_branch_lengths"], label_normalization: "first_token_accession" },
    metrics: { ...RUN_RESPONSE.metrics, warnings: ["tree_negative_branch_lengths"],
      tree: { ...RUN_RESPONSE.metrics.tree, branch_length_valid: true,
        branch_length_nonnegative: false, usable_for_length_layout: false,
        branch_lengths: { invalid_count: 0, negative_count: 1 } } },
    tree_source: "iqtree_report_final_tree",
    tree_artifacts: [
      { name: "IQ-TREE treefile", checksum: "a".repeat(64) },
      { name: "starting tree.nhx", checksum: "b".repeat(64) }
    ]
  };
  const { page, errors } = await openPage(withWarning);
  await loadFasta(page, FASTA);
  await page.click("#phylo-plan");
  await page.waitForFunction(() => document.querySelectorAll("#phylo-plan-steps li").length === 7);
  await page.check("#phylo-approve-check");
  await page.click("#phylo-run");
  await page.waitForSelector("#phylo-results:not([hidden])");
  assert.match(await page.locator("#phylo-status").innerText(), /warnings/i);
  assert.match(await page.locator(".phylo-layout-mode").innerText(), /cladogram/i);
  assert.match(await page.locator("#phylo-metrics").innerText(), /Negative branch lengths[\s\S]*1/);
  assert.match(await page.locator("#phylo-interpretation").innerText(), /negative/i);
  assert.match(await page.locator("#phylo-metrics").innerText(), /Tree source[\s\S]*iqtree_report_final_tree/);
  assert.match(await page.locator("#phylo-interpretation").innerText(), /retained separately[\s\S]*starting tree\.nhx/);
  assert.equal(await page.locator("#phylo-tree svg .phylo-tip").count(), 3);
  assert.deepEqual(errors, []);
  await page.close();
});

test("FIXTURE UI: URL resume params are forwarded only after approval; no secrets are sent", async () => {
  const jobId = "4838ba20a6d8676526e1c47a033d95de";
  const iqtreeJobId = "4838ba20a6d8676542ae6f938b169e38";
  const historyId = "11ac94870d0bb33adfdcc31d5164dd84";
  const query = `?resume_provider_job_id=${jobId}&resume_iqtree_provider_job_id=${iqtreeJobId}&history_id=${historyId}&api_key=stub-secret`;
  const { page, errors } = await openPage(RUN_RESPONSE, query);
  await loadFasta(page, FASTA);
  await page.click("#phylo-plan");
  await page.waitForFunction(() => document.querySelectorAll("#phylo-plan-steps li").length === 7);
  // The approval gate is unchanged: no run call before the checkbox is checked.
  assert.equal(await page.locator("#phylo-run").isDisabled(), true);
  let runCalls = await page.evaluate(() => window.__calls.filter((item) => item.url.includes("/api/ai/workflows/phylo/run")));
  assert.equal(runCalls.length, 0);
  await page.check("#phylo-approve-check");
  await page.click("#phylo-run");
  await page.waitForSelector("#phylo-results:not([hidden])");
  runCalls = await page.evaluate(() => window.__calls.filter((item) => item.url.includes("/api/ai/workflows/phylo/run")));
  assert.equal(runCalls.length, 1);
  const body = JSON.parse(runCalls[0].body);
  const expectedHash = await page.evaluate(async (fasta) => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fasta));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }, FASTA);
  assert.equal(body.reviewed_input_sha256, expectedHash,
    "the Worker receives the exact fingerprint of the reviewed FASTA");
  assert.equal(body.resume_provider_job_id, jobId);
  assert.equal(body.resume_iqtree_provider_job_id, iqtreeJobId);
  assert.equal(body.history_id, historyId);
  assert.equal(body.api_key, undefined);
  assert.doesNotMatch(runCalls[0].body, /stub-secret|X-API-Key/i);
  assert.deepEqual(errors, []);
  await page.close();
});


test("FIXTURE UI: editing FASTA after approval clears the plan and requires fresh approval", async () => {
  const { page, errors } = await openPage();
  await loadFasta(page, FASTA);
  await page.click("#phylo-plan");
  await page.waitForSelector("#phylo-plan-view:not([hidden])");
  assert.equal(await page.locator("#phylo-approve-check").isChecked(), false);
  await page.check("#phylo-approve-check");
  assert.equal(await page.locator("#phylo-run").isEnabled(), true);
  assert.deepEqual(await page.evaluate(() => window.__calls), [],
    "plan review and the first approval checkbox do not submit a request");

  const changedFasta = FASTA.replace("taxon_b", "taxon_b_revised");
  await loadFasta(page, changedFasta);
  assert.equal(await page.locator("#phylo-plan-view").isHidden(), true,
    "the previous plan must be hidden when its FASTA changes");
  assert.equal(await page.locator("#phylo-approve-check").isChecked(), false,
    "consent for previous bytes must be cleared");
  assert.equal(await page.locator("#phylo-run").isDisabled(), true,
    "the old approval must not enable a run");

  // Even a programmatic change event on the hidden checkbox cannot revive
  // approval because the reviewed plan has been invalidated.
  await page.locator("#phylo-approve-check").evaluate((checkbox) => {
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
  });
  assert.equal(await page.locator("#phylo-approve-check").isChecked(), true);
  assert.equal(await page.locator("#phylo-run").isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.__calls), []);

  // Re-inspect the new FASTA; this produces a new fingerprint and resets the
  // checkbox again. Only a new explicit approval enables the run.
  await page.click("#phylo-plan");
  await page.waitForSelector("#phylo-plan-view:not([hidden])");
  assert.equal(await page.locator("#phylo-approve-check").isChecked(), false);
  await page.check("#phylo-approve-check");
  assert.equal(await page.locator("#phylo-run").isEnabled(), true);
  await page.click("#phylo-run");
  await page.waitForSelector("#phylo-results:not([hidden])");

  const runCalls = await page.evaluate(() => window.__calls.filter((item) =>
    item.url.includes("/api/ai/workflows/phylo/run")));
  assert.equal(runCalls.length, 1);
  const body = JSON.parse(runCalls[0].body);
  const expectedHash = await page.evaluate(async (fasta) => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fasta));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }, changedFasta);
  assert.equal(body.fasta_text, changedFasta);
  assert.equal(body.reviewed_input_sha256, expectedHash);
  assert.equal(body.approved, true);
  assert.equal(body.consent_granted, true);
  assert.deepEqual(errors, []);
  await page.close();
});
