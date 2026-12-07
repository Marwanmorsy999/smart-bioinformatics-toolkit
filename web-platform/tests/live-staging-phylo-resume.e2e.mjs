import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
assert.equal(BASE, "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev");
const MAFFT_JOB = "4838ba20a6d867657c073755a8207b98";
const HISTORY_ID = "11ac94870d0bb33a3ba34b64adc1aa2d";
const fasta = await readFile(new URL("./fixtures/live-phylo-reference-panel.fasta", import.meta.url), "utf8");
const metadata = await readFile(new URL("./fixtures/live-phylo-reference-panel.metadata.csv", import.meta.url), "utf8");
const email = "sba-phylo-resume-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(600000);

async function readProviderState() {
  return page.evaluate(async (jobId) => {
    const response = await fetch("/api/ai/workflows/phylo/tool?job_id=" + encodeURIComponent(jobId), {
      credentials: "same-origin",
      headers: { Accept: "application/json" }
    });
    const outer = await response.json();
    let raw = null;
    try { raw = JSON.parse(outer?.body ?? ""); } catch {}
    const state = String(raw?.state ?? raw?.job_state ?? raw?.status ?? "").toLowerCase();
    return {
      http: response.status,
      provider_http: outer?.status ?? null,
      state: state || "unknown",
      terminal: ["ok", "success", "succeeded", "error", "failed", "deleted"].includes(state)
    };
  }, MAFFT_JOB);
}

try {
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging Phylogenetics Resume QA");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  await page.waitForFunction(() => /Signed in as .*server-verified/.test(
    document.getElementById("wb-session-identity")?.textContent || ""
  ), null, { timeout: 60000 });

  let providerState = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    providerState = await readProviderState();
    if (providerState.http !== 200 || providerState.provider_http !== 200) {
      throw new Error("Read-only MAFFT status probe failed: " + JSON.stringify(providerState));
    }
    if (providerState.terminal) break;
    await new Promise((resolve) => setTimeout(resolve, 15000));
  }

  const evidence = {
    original_run_id: "run_ad1bcd58a4df8ad7",
    original_history_id: HISTORY_ID,
    mafft_provider_job_id: MAFFT_JOB,
    mafft_state: providerState,
    source_fasta_sha256: createHash("sha256").update(fasta).digest("hex"),
    metadata_bytes: metadata.length,
    recovery_upload_count: 0,
    recovery_mafft_resubmission_count: 0
  };

  if (["error", "failed", "deleted"].includes(providerState.state)) {
    console.log("LIVE_STAGING_PHYLO_RESUME_TERMINAL_FAILURE " + JSON.stringify(evidence));
    throw new Error("The original Galaxy MAFFT job reached terminal state " + providerState.state + "; it cannot be resumed.");
  }
  if (!["ok", "success", "succeeded"].includes(providerState.state)) {
    console.log("LIVE_STAGING_PHYLO_RESUME_STILL_RUNNING " + JSON.stringify(evidence));
    process.exitCode = 2;
  } else {
    // Resume from the existing, completed MAFFT job and original Galaxy history.
    // The Worker reads that job/output, does not upload FASTA, and submits only IQ-TREE.
    await page.goto(BASE + "/phylo.html?resume_provider_job_id=" + MAFFT_JOB + "&history_id=" + HISTORY_ID, {
      waitUntil: "domcontentloaded"
    });
    await page.fill("#phylo-fasta-text", fasta);
    await page.fill("#phylo-objective", "Resume existing MAFFT output and complete IQ-TREE inference for the six public 16S reference sequences.");
    await page.click("#phylo-plan");
    await page.waitForSelector("#phylo-plan-view:not([hidden])");
    await page.check("#phylo-approve-check");

    const responsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/ai/workflows/phylo/run"
        && response.request().method() === "POST", { timeout: 600000 });
    await page.click("#phylo-run");
    const response = await responsePromise;
    const result = await response.json();
    const finalEvidence = {
      ...evidence,
      recovery_http: response.status(),
      run_id: result.run_id ?? null,
      history_id: result.history_id ?? null,
      job_ids: result.job_ids ?? null,
      tool_versions: result.tool_versions ?? null,
      workflow_completed: result.workflow_completed === true,
      validation: result.validation ? {
        status: result.validation.status,
        alignment_valid: result.validation.alignment?.valid,
        alignment_records: result.validation.alignment?.records,
        tree_valid: result.validation.tree?.valid
      } : null,
      provenance: (result.provenance ?? []).map((step) => ({
        step_id: step.step_id, status: step.status, tool_id: step.tool_id ?? null,
        provider_job_id: step.provider_job_id ?? null, tool_version: step.tool_version ?? null
      })),
      retrieved_artifacts: (result.retrieval?.files ?? []).map((file) => ({
        name: file.name, kind: file.kind, sha256: file.checksum, bytes: file.bytes
      })),
      error: result.error ?? result.error_code ?? null
    };
    console.log("LIVE_STAGING_PHYLO_RESUME_RESULT " + JSON.stringify(finalEvidence));
    assert.equal(response.status(), 200, "Resume did not complete: " + JSON.stringify(finalEvidence));
    assert.equal(result.workflow_completed, true);
    assert.ok(["pass", "pass_with_warnings"].includes(result.validation?.status));
    assert.equal(result.validation?.alignment?.valid, true);
    assert.equal(result.validation?.alignment?.records, 6);
    assert.equal(result.validation?.tree?.valid, true);
    assert.ok(result.job_ids?.galaxy_iqtree);
    assert.ok(result.alignment_text && result.tree_newick);
  }
} catch (error) {
  console.log("LIVE_STAGING_PHYLO_RESUME_FAILED " + JSON.stringify({
    message: String(error?.message ?? error).slice(0, 600)
  }));
  throw error;
} finally {
  await context.close();
  await browser.close();
}
