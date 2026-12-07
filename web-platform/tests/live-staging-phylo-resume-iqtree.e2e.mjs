import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
assert.equal(BASE, "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev");
const MAFFT_JOB = "4838ba20a6d867657c073755a8207b98";
const IQTREE_JOB = "4838ba20a6d86765b8ece7c3e1f2ee69";
const HISTORY_ID = "11ac94870d0bb33a3ba34b64adc1aa2d";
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
  const terminalFailure = new Set(["error", "failed", "deleted"]);
  for (let attempt = 0; attempt < 24; attempt += 1) {
    [mafft, iqtree] = await Promise.all([
      readProviderState(MAFFT_JOB),
      readProviderState(IQTREE_JOB)
    ]);
    assert.equal(mafft.http, 200);
    assert.equal(mafft.provider_http, 200);
    assert.equal(iqtree.http, 200);
    assert.equal(iqtree.provider_http, 200);
    if (terminalFailure.has(mafft.state) || terminalFailure.has(iqtree.state)) break;
    if (["ok", "success", "succeeded"].includes(mafft.state)
      && ["ok", "success", "succeeded"].includes(iqtree.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 15000));
  }

  const evidence = {
    original_run_id: "run_ad1bcd58a4df8ad7",
    recovery_run_id: "run_7ac862dd8e2749d7",
    history_id: HISTORY_ID,
    mafft_provider_job_id: MAFFT_JOB,
    iqtree_provider_job_id: IQTREE_JOB,
    mafft_state: mafft,
    iqtree_state: iqtree,
    source_fasta_sha256: createHash("sha256").update(fasta).digest("hex"),
    metadata_bytes: metadata.length,
    additional_uploads: 0,
    additional_mafft_submissions: 0,
    additional_iqtree_submissions: 0
  };

  if (terminalFailure.has(mafft.state) || terminalFailure.has(iqtree.state)) {
    console.log("LIVE_STAGING_PHYLO_PROVIDER_TERMINAL_FAILURE " + JSON.stringify(evidence));
    throw new Error("An existing Galaxy tool job reached terminal failure; recovery will not submit a replacement.");
  }
  if (!["ok", "success", "succeeded"].includes(mafft.state)
    || !["ok", "success", "succeeded"].includes(iqtree.state)) {
    console.log("LIVE_STAGING_PHYLO_PROVIDER_JOBS_STILL_RUNNING " + JSON.stringify(evidence));
    process.exitCode = 2;
  } else {
    // Recover both completed provider jobs read-only. This does not upload data
    // or submit MAFFT/IQ-TREE again; it only resolves and downloads their outputs.
    const query = new URLSearchParams({
      resume_provider_job_id: MAFFT_JOB,
      resume_iqtree_provider_job_id: IQTREE_JOB,
      history_id: HISTORY_ID
    });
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
    const treeFile = files.find((item) => item.kind === "tree" && item.checksum === treeHash);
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
        alignment: alignmentFile ? { name: alignmentFile.name, dataset_id: alignmentFile.dataset_id, sha256: alignmentHash, bytes: alignmentFile.bytes } : null,
        tree: treeFile ? { name: treeFile.name, dataset_id: treeFile.dataset_id, sha256: treeHash, bytes: treeFile.bytes } : null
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
    assert.equal(result.resume_iqtree?.provider_job_id, IQTREE_JOB);
    assert.equal(result.resume?.resumed_from_provider_job, true);
    assert.equal(result.resume_iqtree?.resumed_from_provider_job, true);
    assert.ok(alignmentFile, "Retrieved alignment does not match its independent SHA-256.");
    assert.ok(treeFile, "Retrieved Newick tree does not match its independent SHA-256.");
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
