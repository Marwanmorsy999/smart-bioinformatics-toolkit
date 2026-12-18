import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { parseNewick, analyzeTree } from "../public/js/phylo-tree-view.js";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
assert.equal(BASE, "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev");
// IDs identify the already-submitted MAFFT job from the timed-out original
// run. IQ-TREE is absent in that run, so recovery will reuse MAFFT read-only and
// submit only the missing IQ-TREE step after the MAFFT output is verified.
const MAFFT_JOB = String(process.env.PHYLO_MAFFT_PROVIDER_JOB_ID || "").trim();
const IQTREE_JOB = String(process.env.PHYLO_IQTREE_PROVIDER_JOB_ID || "").trim();
const HISTORY_ID = String(process.env.PHYLO_ORIGINAL_HISTORY_ID || "").trim();
const ORIGINAL_RUN_ID = String(process.env.PHYLO_ORIGINAL_RUN_ID || "").trim();
assert.ok(MAFFT_JOB && HISTORY_ID && ORIGINAL_RUN_ID, "The original MAFFT job, run, and Galaxy history IDs are required.");
const fasta = await readFile(new URL("./fixtures/live-phylo-reference-panel.fasta", import.meta.url), "utf8");
const metadata = await readFile(new URL("./fixtures/live-phylo-reference-panel.metadata.csv", import.meta.url), "utf8");
const email = "sba-phylo-iq-resume-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(600000);

async function readProviderState(jobId) {
  return page.evaluate(async (id) => {
    const response = await fetch("/api/ai/workflows/phylo/tool?job_id=" + encodeURIComponent(id), {
      credentials: "same-origin",
      headers: { Accept: "application/json" }
    });
    const outer = await response.json();
    let raw = null;
    try { raw = JSON.parse(outer?.body ?? ""); } catch {}
    const state = String(raw?.state ?? raw?.job_state ?? raw?.status ?? "").toLowerCase();
    return { http: response.status, provider_http: outer?.status ?? null, state: state || "unknown" };
  }, jobId);
}

try {
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging IQ-TREE Recovery QA");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  await page.waitForFunction(() => /Signed in as .*server-verified/.test(
    document.getElementById("wb-session-identity")?.textContent || ""
  ), null, { timeout: 60000 });

  let mafft = null;
  let iqtree = null;
  const terminalFailure = new Set(["error", "failed", "deleted", "timeout"]);
  const succeeded = (state) => ["ok", "success", "succeeded"].includes(String(state ?? "").toLowerCase());
  for (let attempt = 0; attempt < 24; attempt += 1) {
    mafft = await readProviderState(MAFFT_JOB);
    if (IQTREE_JOB) iqtree = await readProviderState(IQTREE_JOB);
    assert.equal(mafft.http, 200);
    assert.equal(mafft.provider_http, 200);
    if (IQTREE_JOB) {
      assert.equal(iqtree.http, 200);
      assert.equal(iqtree.provider_http, 200);
    }
    if (terminalFailure.has(mafft.state) || (IQTREE_JOB && terminalFailure.has(iqtree.state))) break;
    if (succeeded(mafft.state) && (!IQTREE_JOB || succeeded(iqtree.state))) break;
    await new Promise((resolve) => setTimeout(resolve, 15000));
  }

  const evidence = {
    original_run_id: ORIGINAL_RUN_ID,
    history_id: HISTORY_ID,
    mafft_provider_job_id: MAFFT_JOB,
    iqtree_provider_job_id: IQTREE_JOB || null,
    mafft_state: mafft,
    iqtree_state: iqtree,
    source_fasta_sha256: createHash("sha256").update(fasta).digest("hex"),
    metadata_bytes: metadata.length,
    additional_uploads: 0,
    additional_mafft_submissions: 0,
    additional_iqtree_submissions: IQTREE_JOB ? 0 : 1
  };

  if (terminalFailure.has(mafft.state) || (IQTREE_JOB && terminalFailure.has(iqtree.state))) {
    console.log("LIVE_STAGING_PHYLO_PROVIDER_TERMINAL_FAILURE " + JSON.stringify(evidence));
    throw new Error("An existing Galaxy tool job reached terminal failure; recovery will not submit a replacement.");
  }
  if (!succeeded(mafft.state) || (IQTREE_JOB && !succeeded(iqtree.state))) {
    console.log("LIVE_STAGING_PHYLO_PROVIDER_JOBS_STILL_RUNNING " + JSON.stringify(evidence));
    process.exitCode = 2;
  } else {
    // Reuse the existing MAFFT job read-only. This run had no IQ-TREE job yet,
    // so the server will submit only that missing step after verifying MAFFT's
    // existing output; it must not upload the FASTA or submit MAFFT again.
    const query = new URLSearchParams({
      resume_provider_job_id: MAFFT_JOB,
      history_id: HISTORY_ID
    });
    if (IQTREE_JOB) query.set("resume_iqtree_provider_job_id", IQTREE_JOB);
    await page.goto(BASE + "/phylo.html?" + query.toString(), { waitUntil: "domcontentloaded" });
    await page.fill("#phylo-fasta-text", fasta);
    await page.fill("#phylo-objective", "Recover real MAFFT and IQ-TREE outputs from the already completed staging Galaxy jobs.");
    await page.click("#phylo-plan");
    await page.waitForSelector("#phylo-plan-view:not([hidden])");
    await page.check("#phylo-approve-check");

    const responsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/ai/workflows/phylo/run"
        && response.request().method() === "POST", { timeout: 600000 });
    await page.click("#phylo-run");
    const response = await responsePromise;
    const result = await response.json();
    const sum = (value) => createHash("sha256").update(value, "utf8").digest("hex");
    const alignmentHash = typeof result.alignment_text === "string" ? sum(result.alignment_text) : null;
    const treeHash = typeof result.tree_newick === "string" ? sum(result.tree_newick) : null;
    const files = result.retrieval?.files ?? [];
    const alignmentFile = files.find((item) => item.kind === "alignment" && item.checksum === alignmentHash);
    // IQ-TREE's report can contain the final ML Newick tree even where Galaxy
    // exposes no separate file classified as kind="tree". Parse the exact
    // returned tree independently instead of incorrectly requiring that file.
    const parsedTree = result.tree_newick ? parseNewick(result.tree_newick) : null;
    const treeStats = analyzeTree(parsedTree);
    const treeTipNames = [];
    (function collectTips(node) {
      if (!node) return;
      if (node.children.length === 0) treeTipNames.push(node.name ?? "");
      else for (const child of node.children) collectTips(child);
    })(parsedTree);
    const output = {
      ...evidence,
      recovery_http: response.status(),
      output_run_id: result.run_id ?? null,
      output_history_id: result.history_id ?? null,
      job_ids: result.job_ids ?? null,
      tool_versions: result.tool_versions ?? null,
      workflow_completed: result.workflow_completed === true,
      validation: result.validation ? {
        status: result.validation.status,
        alignment_valid: result.validation.alignment?.valid,
        alignment_records: result.validation.alignment?.records,
        tree_valid: result.validation.tree?.valid,
        warnings: result.validation.warnings ?? []
      } : null,
      resume: result.resume ? {
        provider_job_id: result.resume.provider_job_id,
        provider_job_state: result.resume.provider_job_state,
        resumed_from_provider_job: result.resume.resumed_from_provider_job,
        alignment_checksum: result.resume.alignment_checksum
      } : null,
      resume_iqtree: result.resume_iqtree ? {
        provider_job_id: result.resume_iqtree.provider_job_id,
        provider_job_state: result.resume_iqtree.provider_job_state,
        resumed_from_provider_job: result.resume_iqtree.resumed_from_provider_job,
        final_tree_present: result.resume_iqtree.final_tree_present,
        tree_source: result.resume_iqtree.tree_source
      } : null,
      artifacts: {
        count: files.length,
        files: files.map((item) => ({ name: item.name, kind: item.kind, dataset_id: item.dataset_id ?? null,
          sha256: item.checksum ?? null, bytes: item.bytes, source_role: item.source_role ?? null })),
        alignment: alignmentFile ? { name: alignmentFile.name, dataset_id: alignmentFile.dataset_id, sha256: alignmentHash, bytes: alignmentFile.bytes } : null,
        iqtree_final_tree: {
          source: result.resume_iqtree?.tree_source ?? null,
          sha256: treeHash,
          bytes: typeof result.tree_newick === "string" ? Buffer.byteLength(result.tree_newick, "utf8") : 0,
          parsed_tip_count: treeStats.tipCount,
          parsed_tip_names: treeTipNames
        }
      },
      provenance: (result.provenance ?? []).map((step) => ({
        step_id: step.step_id, status: step.status, provider_job_id: step.provider_job_id ?? null,
        resumed: step.resumed === true, tool_id: step.tool_id, tool_version: step.tool_version ?? null
      })),
      error: result.error ?? result.error_code ?? null
    };
    console.log("LIVE_STAGING_PHYLO_RECOVERED_RESULTS " + JSON.stringify(output));
    assert.equal(response.status(), 200, "Existing-job recovery did not complete: " + JSON.stringify(output));
    assert.equal(result.workflow_completed, true);
    assert.ok(["pass", "pass_with_warnings"].includes(result.validation?.status));
    assert.equal(result.validation?.alignment?.valid, true);
    assert.equal(result.validation?.alignment?.records, 6);
    assert.equal(result.validation?.tree?.valid, true);
    assert.equal(result.resume?.provider_job_id, MAFFT_JOB);
    assert.equal(result.resume?.resumed_from_provider_job, true);
    assert.ok(alignmentFile, "Retrieved alignment does not match its independent SHA-256.");

    const uploadStep = (result.provenance ?? []).find((step) => step.step_id === "upload_input");
    const mafftStep = (result.provenance ?? []).find((step) => step.step_id === "galaxy_mafft");
    const iqtreeStep = (result.provenance ?? []).find((step) => step.step_id === "galaxy_iqtree");
    assert.equal(uploadStep?.resumed, true, "The original input upload must be reused.");
    assert.equal(uploadStep?.provider_job_id ?? null, null, "Recovery must not upload the input again.");
    assert.equal(mafftStep?.resumed, true, "The original MAFFT job must be reused.");
    assert.equal(mafftStep?.provider_job_id, MAFFT_JOB);
    assert.ok(iqtreeStep?.provider_job_id, "IQ-TREE must complete with a real Galaxy provider job ID.");
    assert.notEqual(iqtreeStep.provider_job_id, MAFFT_JOB);
    if (IQTREE_JOB) {
      assert.equal(result.resume_iqtree?.provider_job_id, IQTREE_JOB);
      assert.equal(result.resume_iqtree?.resumed_from_provider_job, true);
      assert.equal(result.resume_iqtree?.final_tree_present, true);
      assert.equal(result.resume_iqtree?.tree_source, "iqtree_report_final_tree");
    } else {
      assert.notEqual(iqtreeStep.resumed, true, "This run submits only the missing IQ-TREE step.");
    }
    assert.ok(result.tree_newick?.trim(), "The IQ-TREE report did not yield its final Newick tree.");
    assert.equal(treeStats.tipCount, 6, "The independently parsed final tree must contain all six taxa.");
    assert.equal(treeTipNames.length, 6);
    assert.ok(treeTipNames.every((name) => name.length > 0), "Every tree tip must have a taxon label.");
    assert.equal(new Set(treeTipNames).size, 6, "Tree tip labels must be unique.");
    assert.equal(treeHash, sum(result.tree_newick), "The final Newick checksum must be reproducible.");
  }
} catch (error) {
  console.log("LIVE_STAGING_PHYLO_IQTREE_RECOVERY_FAILED " + JSON.stringify({
    message: String(error?.message ?? error).slice(0, 700)
  }));
  throw error;
} finally {
  await context.close();
  await browser.close();
}
