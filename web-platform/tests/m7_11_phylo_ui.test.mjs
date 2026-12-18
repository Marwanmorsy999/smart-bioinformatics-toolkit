// M7.11 OFFLINE BROWSER TESTS — fixture-based, labelled, no live provider.
// Every fetch() is stubbed before page scripts run. The run response below is a
// FIXTURE, never presented by the page as a fresh scientific result.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { chromium } from "playwright";
import { startStaticServer } from "./helpers/static-server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let PAGE;
let staticServer;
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
  staticServer = await startStaticServer(resolve(HERE, "../public"));
  PAGE = `${staticServer.baseUrl}/phylo.html`;
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  await staticServer?.close();
});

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
  const cryptoReady = await page.evaluate(() => ({
    secure: window.isSecureContext,
    digest: typeof window.crypto?.subtle?.digest
  }));
  assert.equal(cryptoReady.secure, true, `secure browser origin required: ${JSON.stringify(cryptoReady)}`);
  assert.equal(cryptoReady.digest, "function", "Web Crypto SHA-256 must be available on the browser test origin");
  return { page, errors };
}

async function loadFasta(page, text) {
  await page.fill("#phylo-fasta-text", text);
}

async function waitForPhyloOutcome(page, errors) {
  try {
    await page.waitForFunction(() => /Analysis did not complete:|Tree generated and validated/i.test(
      document.getElementById("phylo-status")?.textContent ?? ""
    ), null, { timeout: 8000 });
  } catch (cause) {
    const browserState = await page.evaluate(async () => {
      let digest = "unavailable";
      try {
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode("diagnostic"));
        digest = "works";
      } catch (error) {
        digest = `failed: ${error?.name ?? "Error"}: ${error?.message ?? String(error)}`;
      }
      return {
        url: location.href,
        secureContext: window.isSecureContext,
        cryptoSubtle: typeof crypto?.subtle,
        cryptoDigest: typeof crypto?.subtle?.digest,
        digestTest: digest,
        runButton: {
          text: document.getElementById("phylo-run")?.textContent,
          disabled: document.getElementById("phylo-run")?.disabled
        },
        status: document.getElementById("phylo-status")?.textContent,
        resultsHidden: document.getElementById("phylo-results")?.hidden,
        calls: window.__calls ?? []
      };
    });
    throw new Error(`Phylogenetics browser did not complete: ${JSON.stringify({ browserState, pageErrors: errors, cause: String(cause) })}`);
  }
}



test("PUBLIC UI: validates multi-FASTA and needs no login, plan screen or manual approval", async () => {
  const { page, errors } = await openPage();
  await loadFasta(page, ">a\nACGT\n>a\nACGT\n>b\nACGT\n");
  assert.match(await page.locator("#phylo-fasta-stats").innerText(), /Duplicate identifiers/);
  assert.equal(await page.locator("#phylo-run").isDisabled(), true);

  await loadFasta(page, ">a\nACGTZZ\n>b\nACGT\n>c\nACGT\n");
  assert.match(await page.locator("#phylo-fasta-stats").innerText(), /non-nucleotide characters/);
  assert.equal(await page.locator("#phylo-run").isDisabled(), true);

  await loadFasta(page, ">a\nACGT\n");
  assert.equal(await page.locator("#phylo-identify-link").isVisible(), true);
  assert.equal(await page.locator("#phylo-run").isDisabled(), true);

  await loadFasta(page, FASTA);
  assert.match(await page.locator("#phylo-fasta-stats").innerText(), /Records: 3; unique IDs: 3/);
  assert.equal(await page.locator("#phylo-run").isEnabled(), true);
  assert.deepEqual(await page.evaluate(() => window.__calls), [],
    "loading and validating inputs must not contact any service");
  const visibleNav = await page.locator("#primary-nav").innerText();
  assert.doesNotMatch(visibleNav, /workspace|workbench|history/i);
  assert.deepEqual(errors, []);
  await page.close();
});

test("PUBLIC UI: one Run click starts the workflow and renders retrieved outputs", async () => {
  const { page, errors } = await openPage();
  await loadFasta(page, FASTA);
  await page.fill("#phylo-objective", "Infer relationships among these taxa");
  await page.click("#phylo-run");
  await waitForPhyloOutcome(page, errors);

  const calls = await page.evaluate(() => window.__calls);
  const runCalls = calls.filter((item) => item.url.includes("/api/ai/workflows/phylo/run"));
  assert.equal(runCalls.length, 1);
  const body = JSON.parse(runCalls[0].body);
  const expectedHash = await page.evaluate(async (fasta) => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fasta));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }, FASTA);
  assert.equal(body.fasta_text, FASTA);
  assert.equal(body.reviewed_input_sha256, expectedHash);
  assert.equal(body.approved, true);
  assert.equal(body.consent_granted, true);
  assert.equal(body.resume_provider_job_id, undefined);
  assert.equal(body.history_id, undefined);
  assert.equal(calls.some((item) => item.url.includes("/api/providers/galaxy/capabilities")), false);
  assert.equal(calls.some((item) => item.url.includes("/api/workspace/")), false);
  assert.equal(calls.some((item) => item.url.includes("/api/auth/")), false);

  assert.equal(await page.locator("#phylo-tree svg .phylo-tip").count(), 3);
  assert.match(await page.locator("#phylo-metrics").innerText(), /Conserved columns[\s\S]*4/);
  assert.equal(await page.locator("#phylo-downloads button").count(), 4);
  assert.match(await page.locator("#phylo-status").innerText(), /successfully/);
  assert.deepEqual(errors, []);
  await page.close();
});

test("FIXTURE UI: incomplete workflow never draws or exports a missing tree", async () => {
  const noTree = {
    ...RUN_RESPONSE,
    tree_newick: null,
    alignment_text: null,
    workflow_completed: false,
    validation: {
      status: "failed",
      retrieval_errors: [{ reason: "no_valid_newick_tree_retrieved" }],
      alignment: { valid: false },
      tree: { valid: false }
    },
    provenance: [{ step_id: "galaxy_mafft", status: "failed" }]
  };
  const { page, errors } = await openPage(noTree);
  await loadFasta(page, FASTA);
  await page.click("#phylo-run");
  await waitForPhyloOutcome(page, errors);
  assert.equal(await page.locator("#phylo-tree svg").count(), 0);
  assert.match(await page.locator("#phylo-tree").innerText(), /No tree is available/);
  assert.equal(await page.locator("#phylo-downloads button").nth(0).isDisabled(), true);
  assert.equal(await page.locator("#phylo-downloads button").nth(1).isDisabled(), true);
  assert.match(await page.locator("#phylo-status").innerText(), /did not complete/);
  assert.deepEqual(errors, []);
  await page.close();
});

test("FIXTURE UI: negative ML branch length is retained and clearly warned", async () => {
  const negativeTree = "(taxon_a:-0.0070265625,(taxon_b:0.2,taxon_c:0.3)95/87:0.4);";
  const withWarning = {
    ...RUN_RESPONSE,
    tree_newick: negativeTree,
    workflow_completed: true,
    validation: {
      ...RUN_RESPONSE.validation,
      status: "pass_with_warnings",
      warnings: ["tree_negative_branch_lengths"],
      label_normalization: "first_token_accession"
    },
    metrics: {
      ...RUN_RESPONSE.metrics,
      warnings: ["tree_negative_branch_lengths"],
      tree: {
        ...RUN_RESPONSE.metrics.tree,
        branch_length_valid: true,
        branch_length_nonnegative: false,
        usable_for_length_layout: false,
        branch_lengths: { invalid_count: 0, negative_count: 1 }
      }
    },
    tree_source: "iqtree_report_final_tree",
    tree_artifacts: [
      { name: "IQ-TREE treefile", checksum: "a".repeat(64) },
      { name: "starting tree.nhx", checksum: "b".repeat(64) }
    ]
  };
  const { page, errors } = await openPage(withWarning);
  await loadFasta(page, FASTA);
  await page.click("#phylo-run");
  await waitForPhyloOutcome(page, errors);
  assert.match(await page.locator("#phylo-status").innerText(), /warnings/i);
  assert.match(await page.locator(".phylo-layout-mode").innerText(), /cladogram/i);
  assert.match(await page.locator("#phylo-metrics").innerText(), /Negative branch lengths[\s\S]*1/);
  assert.match(await page.locator("#phylo-interpretation").innerText(), /negative/i);
  assert.equal(await page.locator("#phylo-tree svg .phylo-tip").count(), 3);
  assert.deepEqual(errors, []);
  await page.close();
});

test("PUBLIC UI: editing input updates validation and the Run button without an approval workflow", async () => {
  const { page, errors } = await openPage();
  await loadFasta(page, FASTA);
  assert.equal(await page.locator("#phylo-run").isEnabled(), true);
  await loadFasta(page, ">a\nACGT\n");
  assert.equal(await page.locator("#phylo-run").isDisabled(), true);
  await loadFasta(page, FASTA.replace("taxon_b", "taxon_b_revised"));
  assert.equal(await page.locator("#phylo-run").isEnabled(), true);
  assert.deepEqual(await page.evaluate(() => window.__calls), []);
  assert.deepEqual(errors, []);
  await page.close();
});
