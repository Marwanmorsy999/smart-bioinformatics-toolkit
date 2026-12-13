import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
const APPROVED_BASE = "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev";
const RUN_ID = "job_a8817e35d7534d98";
const RESULT_PATH = "/api/ai/workflows/microbiome/result";
const EXPECTED_EXPORTS = [
  "feature-table.tsv", "rep-seqs.fasta", "taxonomy.tsv", "alpha-diversity.tsv",
  "distance-matrix.tsv", "pcoa-coordinates.tsv", "report.txt", "manifest.json"
];
if (BASE !== APPROVED_BASE) {
  throw new Error("Refusing to run against anything except the approved staging Worker.");
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  acceptDownloads: true,
  deviceScaleFactor: 1
});
const page = await context.newPage();
const outputDir = await mkdtemp(join(tmpdir(), "sba-results-studio-"));
const externalHosts = [];
const writeRequests = [];
const consoleErrors = [];
const pageErrors = [];
let resultResponse = null;

page.on("request", (request) => {
  try {
    const url = new URL(request.url());
    if (url.origin !== new URL(BASE).origin) externalHosts.push(url.hostname);
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
      writeRequests.push(request.method() + " " + url.pathname);
    }
  } catch {}
});
page.on("console", (message) => {
  if (message.type() === "error") consoleErrors.push(message.text().slice(0, 300));
});
page.on("pageerror", (error) => pageErrors.push(error.message.slice(0, 300)));

try {
  const resultPromise = page.waitForResponse((response) => {
    try {
      const url = new URL(response.url());
      return url.origin === new URL(BASE).origin
        && url.pathname === RESULT_PATH
        && response.request().method() === "GET";
    } catch { return false; }
  }, { timeout: 60000 });

  await page.goto(BASE + "/microbiome-studio.html", { waitUntil: "domcontentloaded" });
  const resultResponseHandle = await resultPromise;
  assert.equal(resultResponseHandle.status(), 200, "The deployed read-only result endpoint must return HTTP 200.");
  resultResponse = await resultResponseHandle.json();

  assert.equal(resultResponse.run_id, RUN_ID);
  assert.equal(resultResponse.status, "succeeded");
  assert.equal(resultResponse.access, "public_demo");
  assert.equal(resultResponse.asv?.available, true);
  assert.equal(resultResponse.asv?.sample_count, 34);
  assert.equal(resultResponse.asv?.feature_count, 702);
  assert.equal(resultResponse.asv?.total_assignable_reads, 134820);
  assert.equal(resultResponse.alpha?.samples?.length, 34);
  assert.equal(resultResponse.beta?.metric, "bray_curtis");
  assert.ok(Math.abs(resultResponse.pcoa?.variance_explained?.PC1 - 0.506088) < 0.000001);
  assert.ok(Math.abs(resultResponse.pcoa?.variance_explained?.PC2 - 0.344931) < 0.000001);
  assert.equal(resultResponse.integrity?.valid, true);

  const exports = Array.isArray(resultResponse.exports) ? resultResponse.exports : [];
  assert.deepEqual(exports.map((entry) => entry.name).sort(), [...EXPECTED_EXPORTS].sort());
  for (const entry of exports) {
    assert.equal(typeof entry.content, "string", "Each genuine export must contain its stored bytes: " + entry.name);
    const bytes = Buffer.from(entry.content, "utf8");
    assert.equal(bytes.length, entry.bytes, "Stored byte count must match the response: " + entry.name);
    const checksum = createHash("sha256").update(bytes).digest("hex");
    assert.equal(checksum, entry.checksum, "Stored checksum must match its exact export bytes: " + entry.name);
  }

  await page.waitForFunction(() => document.getElementById("studio-status")?.textContent?.includes("Loaded genuine result"), null, { timeout: 30000 });
  const runline = await page.locator("#ov-runline").innerText();
  assert.ok(runline.includes(RUN_ID) && /status succeeded/i.test(runline), runline);
  const sampleLabel = await page.locator("#sb-count").innerText();
  assert.match(sampleLabel, /Showing 34 of 34/, sampleLabel);
  assert.equal(await page.locator("#dv-table tbody tr").count(), 34);
  const taxonomyLabel = await page.locator("#tx-count").innerText();
  assert.match(taxonomyLabel, /702 assignment\(s\) found/i, taxonomyLabel);
  assert.equal(await page.locator("#dv-chart svg").count(), 1);
  assert.equal(await page.locator("#bd-chart svg").count(), 1);
  const pcoaText = await page.locator("#bd-chart svg").evaluate((element) => element.textContent);
  assert.ok(pcoaText.includes("50.61%") || pcoaText.includes("34.49%"), pcoaText.slice(0, 200));

  await page.locator("#bd-pair-a").selectOption("L1S105");
  await page.locator("#bd-pair-b").selectOption("L1S140");
  const brayCurtis = await page.locator("#bd-pair-value").innerText();
  assert.ok(brayCurtis.includes("0.684022"), brayCurtis);

  const provenance = await page.locator("#mp-exec").innerText();
  assert.ok(provenance.trim().length > 0);
  const exportCount = await page.locator("#ex-list .export-item").count();
  assert.equal(exportCount, EXPECTED_EXPORTS.length);

  // Verify every UI download is byte-identical to the stored API export.
  for (const entry of exports) {
    const exportCard = page.locator("#ex-list .export-item").filter({ hasText: entry.name });
    const downloadPromise = page.waitForEvent("download", { timeout: 15000 });
    await exportCard.locator("button.secondary-button").click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), entry.name);
    const path = join(outputDir, entry.name);
    await download.saveAs(path);
    const downloaded = await readFile(path);
    const stored = Buffer.from(entry.content, "utf8");
    assert.ok(downloaded.equals(stored), "UI download bytes must equal the genuine stored export: " + entry.name);
    assert.equal(createHash("sha256").update(downloaded).digest("hex"), entry.checksum);
  }

  await page.screenshot({ path: join(outputDir, "results-studio-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const mobile = await page.evaluate(() => ({
    scroll_width: document.documentElement.scrollWidth,
    viewport_width: document.documentElement.clientWidth
  }));
  assert.ok(mobile.scroll_width <= mobile.viewport_width + 1, JSON.stringify(mobile));
  await page.screenshot({ path: join(outputDir, "results-studio-mobile.png"), fullPage: true });

  assert.deepEqual(externalHosts, [], "Results Studio must not contact external hosts.");
  assert.deepEqual(writeRequests, [], "Results Studio is read-only and must not submit or mutate jobs.");
  assert.deepEqual(consoleErrors, [], "No browser console errors are expected.");
  assert.deepEqual(pageErrors, [], "No uncaught browser errors are expected.");

  console.log("LIVE_STAGING_RESULTS_STUDIO " + JSON.stringify({
    source: "existing allowlisted public stored result; read-only; no new job",
    run_id: RUN_ID,
    status: resultResponse.status,
    access: resultResponse.access,
    samples: resultResponse.asv.sample_count,
    asvs: resultResponse.asv.feature_count,
    total_assignable_reads: resultResponse.asv.total_assignable_reads,
    pcoa_variance_explained: resultResponse.pcoa.variance_explained,
    bray_curtis_L1S105_L1S140: 0.684022,
    genuine_exports: exports.map((entry) => ({ name: entry.name, bytes: entry.bytes, checksum: entry.checksum })),
    downloads_byte_identical: true,
    desktop_and_mobile: "passed",
    external_requests: externalHosts.length,
    mutating_requests: writeRequests.length,
    console_errors: consoleErrors.length,
    page_errors: pageErrors.length
  }));
} finally {
  await rm(outputDir, { recursive: true, force: true });
  await context.close();
  await browser.close();
}
