import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
assert.equal(BASE, "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev");
const fasta = await readFile(new URL("./fixtures/live-phylo-reference-panel.fasta", import.meta.url), "utf8");
const metadata = await readFile(new URL("./fixtures/live-phylo-reference-panel.metadata.csv", import.meta.url), "utf8");
const records = fasta.trim().split(/^>/m).filter(Boolean).map((part) => {
  const [header, ...sequence] = part.split(/\r?\n/);
  return { header: header.trim(), sequence: sequence.join("").replace(/\s+/g, "") };
});
assert.equal(records.length, 6);
const email = "sba-phylo-live-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(600000);
try {
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging Live Phylogenetics QA");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  await page.waitForFunction(() => /Signed in as .*server-verified/.test(
    document.getElementById("wb-session-identity")?.textContent || ""
  ), null, { timeout: 60000 });

  const preflight = await page.evaluate(async () => {
    const response = await fetch("/api/providers/galaxy/capabilities", { credentials: "same-origin" });
    const data = await response.json();
    const tools = data?.capabilities?.tools ?? [];
    return {
      status: response.status,
      tools: tools.map((tool) => ({ id: tool.id, version: tool.version, name: tool.name })),
      mafft: tools.some((tool) => /mafft/i.test([tool.id, tool.name].join(" "))),
      iqtree: tools.some((tool) => /iq[- ]?tree|iqtree/i.test([tool.id, tool.name].join(" ")))
    };
  });
  assert.equal(preflight.status, 200, "Galaxy preflight failed: " + JSON.stringify(preflight));
  assert.ok(preflight.mafft && preflight.iqtree, "MAFFT and IQ-TREE must both be executable before any upload.");

  await page.goto(BASE + "/phylo.html", { waitUntil: "domcontentloaded" });
  await page.fill("#phylo-fasta-text", fasta);
  await page.fill("#phylo-objective", "Staging execution using six public NCBI 16S reference sequences: MAFFT alignment followed by IQ-TREE inference.");

  // The public phylogenetics page is one-click: clicking Run is the explicit
  // consent. The page then polls the accepted provider jobs and resumes the
  // same run read-only until the workflow finishes or reports a failure.
  const runBodies = [];
  page.on("response", async (response) => {
    try {
      if (new URL(response.url()).pathname !== "/api/ai/workflows/phylo/run"
        || response.request().method() !== "POST") return;
      runBodies.push({ status: response.status(), body: await response.json().catch(() => ({})) });
    } catch {
      // A disposed or non-JSON response is ignored; final assertions use the captured body.
    }
  });
  await page.click("#phylo-run");
  await page.waitForFunction(() => {
    const button = document.getElementById("phylo-run");
    const status = document.getElementById("phylo-status")?.textContent ?? "";
    const label = button?.textContent ?? "";
    return Boolean(document.querySelector("#phylo-tree svg"))
      || (/Tree generated|Analysis did not complete|Job still running|still processing/i.test(status)
        && !/Running|Preparing/i.test(label));
  }, null, { timeout: 840000 });
  const uiStatus = await page.locator("#phylo-status").innerText();
  const finalRun = runBodies.at(-1) ?? { status: 0, body: {} };
  const responseStatus = finalRun.status;
  const result = finalRun.body;
  const summarize = (step) => ({
    step_id: step.step_id,
    status: step.status,
    tool_id: step.tool_id ?? null,
    tool_version: step.tool_version ?? null,
    provider_job_id: step.provider_job_id ?? null
  });
  const evidence = {
    auth: "server-verified staging human session",
    preflight: { http: preflight.status, mafft: preflight.mafft, iqtree: preflight.iqtree,
      executable_tool_count: preflight.tools.length },
    input: { records: records.map((r) => r.header), lengths_bp: records.map((r) => r.sequence.length),
      sha256: createHash("sha256").update(fasta).digest("hex"), metadata_bytes: metadata.length },
    response_http: responseStatus,
    ui_status: uiStatus,
    run_responses: runBodies.map((item) => ({
      status: item.status, workflow_completed: item.body?.workflow_completed === true
    })),
    run_id: result.run_id ?? null,
    history_id: result.history_id ?? null,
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
    provenance: (result.provenance ?? []).map(summarize),
    artifacts: (result.retrieval?.files ?? []).map((file) => ({
      name: file.name, kind: file.kind, sha256: file.checksum, bytes: file.bytes
    })),
    error: result.error ?? result.error_code ?? result.code ?? null
  };
  console.log("LIVE_STAGING_PHYLO_FULL_RUN " + JSON.stringify(evidence));
  assert.equal(responseStatus, 200, "Real Galaxy workflow failed: " + JSON.stringify(evidence));
  assert.equal(result.workflow_completed, true, "Workflow did not complete.");
  assert.ok(["pass", "pass_with_warnings"].includes(result.validation?.status));
  assert.equal(result.validation?.alignment?.valid, true);
  assert.equal(result.validation?.alignment?.records, 6);
  assert.equal(result.validation?.tree?.valid, true);
  assert.ok(result.job_ids?.galaxy_mafft && result.job_ids?.galaxy_iqtree);
  assert.ok(result.alignment_text && result.tree_newick);
} catch (error) {
  console.log("LIVE_STAGING_PHYLO_FULL_RUN_FAILED " + JSON.stringify({
    message: String(error?.message ?? error).slice(0, 500)
  }));
  throw error;
} finally {
  await context.close();
  await browser.close();
}
