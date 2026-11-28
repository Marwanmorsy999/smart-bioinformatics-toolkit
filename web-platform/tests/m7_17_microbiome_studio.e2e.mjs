// M7.17 Results Studio browser acceptance (read-only, local preview server).
// Verifies genuine data rendering, interactions, download SHA-256, no console
// errors, no failed requests, no overflow, and captures desktop/mobile shots.
// No scientific job is submitted; no production/staging resource is touched.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const BASE = process.env.STUDIO_BASE ?? "http://127.0.0.1:8741";
const OUT = path.resolve("evidence-m7-17");
fs.mkdirSync(OUT, { recursive: true });

const CHECKSUM = "ba92b7020d63f5679c43c79832f9c6a2c244faed2b4ef824fdec746b06c0f697";
const findings = [];
const ok = (name, detail) => { findings.push({ name, pass: true, detail }); console.log("PASS", name, detail ?? ""); };
const bad = (name, detail) => { findings.push({ name, pass: false, detail }); console.log("FAIL", name, detail ?? ""); };
const assert = (name, condition, detail) => condition ? ok(name, detail) : bad(name, detail);

async function openPage(browser, viewport) {
  const ctx = await browser.newContext({ viewport, acceptDownloads: true, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 300)); });
  page.on("pageerror", (err) => pageErrors.push(err.message.slice(0, 300)));
  page.on("requestfailed", (req) => failedRequests.push(`${req.url()} ${req.failure()?.errorText ?? ""}`.slice(0, 300)));
  const response = await page.goto(`${BASE}/microbiome-studio.html?run_id=job_a8817e35d7534d98`, {
    waitUntil: "networkidle", timeout: 60000
  });
  await page.waitForFunction(() => document.getElementById("studio-status")?.textContent?.includes("Loaded genuine result"), null, { timeout: 30000 });
  return { ctx, page, response, consoleErrors, pageErrors, failedRequests };
}

(async () => {
  const browser = await chromium.launch({ headless: true });

  // ---------- Desktop ----------
  {
    const { ctx, page, response, consoleErrors, pageErrors, failedRequests } = await openPage(browser, { width: 1440, height: 900 });

    assert("page_http_200", response.status() === 200, `status ${response.status()}`);

    const runline = await page.locator("#ov-runline").innerText();
    assert("genuine_run_identity", runline.includes("job_a8817e35d7534d98") && runline.includes("status succeeded"), runline);

    const sampleCount = await page.locator("#sb-count").innerText();
    assert("34_samples_rendered", sampleCount.includes("Showing 34 of 34"), sampleCount);

    const txCount = await page.locator("#tx-count").innerText();
    assert("702_taxonomy_assignments", txCount.includes("702 assignment"), txCount);

    const alphaRows = await page.locator("#dv-table tbody tr").count();
    assert("34_alpha_rows", alphaRows === 34, `rows ${alphaRows}`);

    const alphaChart = await page.locator("#dv-chart svg").count();
    const pcoaChart = await page.locator("#bd-chart svg").count();
    assert("charts_present", alphaChart === 1 && pcoaChart === 1, `alpha ${alphaChart}, pcoa ${pcoaChart}`);

    const pcoaLabel = await page.locator("#bd-chart svg").evaluate((el) => el.textContent).catch(() => "");
    assert("pcoa_variance_labels", pcoaLabel.includes("50.61%") || pcoaLabel.includes("34.49%"), pcoaLabel.slice(0, 160));

    const faithText = await page.locator("#dv-table tbody tr").first().innerText();
    assert("faiths_pd_honest_null", faithText.includes("—"), faithText);

    // Sample search
    await page.locator("#sb-search").fill("L1S105");
    const searched = await page.locator("#sb-count").innerText();
    assert("sample_search_filters", searched.includes("Showing 1 of 34"), searched);
    await page.locator("#sb-search").fill("");

    // Sample selection
    await page.locator("#sb-table tbody tr").first().click();
    const detail = await page.locator("#sb-detail").innerText();
    assert("sample_selection_inspects", detail.includes("Non-chimeric reads") && detail.includes("Faith's PD"), detail.slice(0, 100));

    // Compare (tick two checkboxes)
    const checkboxes = page.locator("#sb-table input[type=checkbox]");
    await checkboxes.nth(0).check();
    await checkboxes.nth(1).check();
    const compareCards = await page.locator("#sb-compare .compare-card").count();
    assert("sample_comparison", compareCards === 2, `cards ${compareCards}`);
    await checkboxes.nth(0).uncheck();
    await checkboxes.nth(1).uncheck();

    // Taxonomy search
    await page.locator("#tx-search").fill("Bacteroides");
    const txSearched = await page.locator("#tx-count").innerText();
    assert("taxonomy_search_filters", /assignment\(s\) found/.test(txSearched) && !txSearched.includes("702 assignment"), txSearched);
    await page.locator("#tx-search").fill("");
    await page.locator("#tx-table tbody tr").first().click();
    const txDetail = await page.locator("#tx-detail").innerText();
    assert("taxonomy_inspection", txDetail.includes("Classifier confidence") && txDetail.includes("domain") && txDetail.includes("phylum"), txDetail.slice(0, 120));

    // Alpha metric interaction
    await page.locator("#dv-metric").selectOption("observed_features");
    const alphaLabel = await page.locator("#dv-chart svg").evaluate((el) => el.textContent).catch(() => "");
    assert("alpha_metric_switch", alphaLabel.includes("Observed features"), alphaLabel.slice(0, 100));

    // PCoA axes interaction
    await page.locator("#bd-axes").selectOption("PC1:PC3");
    const pcoaLabel2 = await page.locator("#bd-chart svg").evaluate((el) => el.textContent).catch(() => "");
    assert("pcoa_axes_switch", pcoaLabel2.includes("PC3"), pcoaLabel2.slice(0, 100));

    // Sample pair readout (reference pair)
    const pair = await page.locator("#bd-pair-value").innerText();
    assert("bray_curtis_pair_value", pair.includes("0.684022"), pair.slice(0, 140));

    // Distance matrix cell interaction
    const cell = page.locator("#bd-matrix tbody tr").nth(0).locator("td.matrix-cell").nth(1);
    await cell.click();
    const pairAfter = await page.locator("#bd-pair-value").innerText();
    assert("distance_matrix_interaction", pairAfter.includes("Bray"), pairAfter.slice(0, 140));

    // Section nav
    await page.locator('.studio-toc nav a[href="#methods"]').click();
    const urlHash = await page.evaluate(() => location.hash);
    assert("section_navigation", urlHash === "#methods", urlHash);

    // Download + SHA-256 verification
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 15000 }),
      page.locator("#ex-list .export-item", { hasText: "feature-table.tsv" }).locator("button").click()
    ]);
    const dlPath = await download.path();
    const bytes = fs.readFileSync(dlPath);
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    assert("feature_table_download_checksum", sha === CHECKSUM, `${download.suggestedFilename()} sha=${sha}`);
    const exStatus = await page.locator("#ex-status").innerText();
    assert("download_ui_verdict", exStatus.includes("MATCHES"), exStatus.slice(0, 160));

    await page.screenshot({ path: path.join(OUT, "studio-desktop.png"), fullPage: true });

    assert("no_console_errors", consoleErrors.length === 0, JSON.stringify(consoleErrors));
    assert("no_page_errors", pageErrors.length === 0, JSON.stringify(pageErrors));
    assert("no_failed_requests", failedRequests.length === 0, JSON.stringify(failedRequests));

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    assert("no_desktop_overflow", !overflow, `scrollWidth>${overflow}`);

    await ctx.close();
  }

  // ---------- Mobile ----------
  {
    const { ctx, page, response, consoleErrors, pageErrors, failedRequests } = await openPage(browser, { width: 390, height: 844 });
    assert("mobile_http_200", response.status() === 200, `status ${response.status()}`);
    const sampleCount = await page.locator("#sb-count").innerText();
    assert("mobile_genuine_data", sampleCount.includes("Showing 34 of 34"), sampleCount);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    assert("no_mobile_overflow", !overflow, `overflow=${overflow}`);
    await page.screenshot({ path: path.join(OUT, "studio-mobile.png"), fullPage: true });
    assert("mobile_no_console_errors", consoleErrors.length === 0, JSON.stringify(consoleErrors));
    assert("mobile_no_page_errors", pageErrors.length === 0, JSON.stringify(pageErrors));
    assert("mobile_no_failed_requests", failedRequests.length === 0, JSON.stringify(failedRequests));
    await ctx.close();
  }

  // ---------- Honest unavailable state (endpoint fails) ----------
  {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const page = await ctx.newPage();
    await page.route("**/api/ai/workflows/microbiome/result*", (route) =>
      route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "No stored microbiome run matches this reference." }) }));
    await page.goto(`${BASE}/microbiome-studio.html?run_id=job_a8817e35d7534d98`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => !document.getElementById("studio-error")?.hidden, null, { timeout: 15000 });
    const errorText = await page.locator("#studio-error").innerText();
    assert("honest_unavailable_state", errorText.includes("could not be retrieved") && errorText.includes("No scientific values"), errorText.slice(0, 160));
    const layoutHidden = await page.locator(".studio-layout").evaluate((el) => el.hidden);
    assert("unavailable_hides_placeholders", layoutHidden === true, `hidden=${layoutHidden}`);
    const runline = await page.locator("#ov-runline").innerText();
    assert("unavailable_no_fabricated_runline", runline.includes("Result unavailable"), runline);
    await page.screenshot({ path: path.join(OUT, "studio-unavailable.png"), fullPage: false });
    await ctx.close();
  }

  await browser.close();
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(findings, null, 2));
  const failed = findings.filter((f) => !f.pass);
  console.log(`\nTOTAL ${findings.length} · PASS ${findings.length - failed.length} · FAIL ${failed.length}`);
  if (failed.length) process.exitCode = 1;
})().catch((err) => { console.error("FATAL", err); process.exit(2); });
