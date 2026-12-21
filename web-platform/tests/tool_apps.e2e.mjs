// Offline browser regressions for BLAST/taxonomy filters, stale FASTA output and pagination.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startStaticServer } from "./helpers/static-server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let server;
let browser;

try {
  server = await startStaticServer(resolve(HERE, "../public"));
  browser = await chromium.launch({ headless: true });

  // Editing a previously analysed FASTA must hide stale output and disable exports.
  {
    const page = await browser.newPage();
    await page.goto(server.baseUrl + "/tools.html#tools");
    await page.fill("#fasta-text", ">sample\nACGTACGTACGT");
    await page.click("#run-primary");
    await page.waitForSelector("#results:not([hidden])");
    assert.equal(await page.locator("#download-json").isDisabled(), false);
    await page.fill("#fasta-text", ">edited\nACGTACGTACGA");
    assert.equal(await page.locator("#results").isHidden(), true);
    assert.equal(await page.locator("#download-json").isDisabled(), true);
    assert.equal(await page.locator("#download-valid-fasta").isDisabled(), true);
    await page.close();
  }

  // BLAST thresholds accept blank, zero and scientific notation, but reject bad numbers/ranges.
  {
    const page = await browser.newPage();
    const tsv = "q1\thitA\t99.0\t100\t1\t0\t1\t100\t1\t100\t1e-50\t200";
    await page.goto(server.baseUrl + "/blast.html");
    await page.fill("#blast-text", tsv);

    // The filter section starts closed, as it can be when a bad value is left in it.
    await page.locator("#max-evalue").evaluate((input) => { input.value = "abc"; });
    await page.click("#run-blast");
    assert.equal(await page.locator("#blast-results").isHidden(), true);
    assert.equal(await page.locator("#max-evalue").getAttribute("aria-invalid"), "true");
    assert.match(await page.locator('[data-field-validation="max-evalue"]').innerText(), /finite number/i);
    assert.equal(await page.locator("#max-evalue").isVisible(), true, "the section holding the marked field is opened");
    assert.match(await page.locator("#blast-error").innerText(), /Maximum E-value must be a finite number/);

    await page.fill("#max-evalue", "-1e-5");
    await page.click("#run-blast");
    assert.equal(await page.locator("#max-evalue").getAttribute("aria-invalid"), "true");
    assert.match(await page.locator('[data-field-validation="max-evalue"]').innerText(), /zero or greater/i);

    await page.fill("#max-evalue", "1e-5");
    await page.click("#run-blast");
    await page.waitForSelector("#blast-results:not([hidden])");
    assert.equal(await page.locator("#max-evalue").getAttribute("aria-invalid"), "false",
      "scientific notation is a valid maximum E-value");

    await page.fill("#min-identity", "101");
    await page.click("#run-blast");
    assert.equal(await page.locator("#blast-results").isHidden(), true,
      "invalid filters must not leave the previous analysis visible");
    assert.equal(await page.locator("#min-identity").getAttribute("aria-invalid"), "true");

    await page.fill("#min-identity", "0");
    await page.fill("#min-coverage", "-1");
    await page.click("#run-blast");
    assert.equal(await page.locator("#min-coverage").getAttribute("aria-invalid"), "true");

    await page.fill("#min-coverage", "0");
    await page.fill("#max-hits", "-1");
    await page.click("#run-blast");
    assert.equal(await page.locator("#max-hits").getAttribute("aria-invalid"), "true");

    await page.fill("#max-hits", "0");
    await page.fill("#max-evalue", "0");
    await page.click("#run-blast");
    await page.waitForSelector("#blast-results:not([hidden])");
    assert.match(await page.locator("#blast-result-status").innerText(), /Analysis complete/);

    await page.fill("#max-evalue", "");
    await page.click("#run-blast");
    await page.waitForFunction(() => document.getElementById("blast-results")?.hidden === false);
    assert.equal(await page.locator("#max-evalue").getAttribute("aria-invalid"), "false");

    // Every BLAST row remains reachable; the interface renders in 500-row batches.
    const rows = Array.from({ length: 1200 }, (_, index) =>
      ["q1", "hit" + String(index).padStart(4, "0"), "99.0", "100", "1", "0", "1", "100", "1", "100", "1e-20", "200"].join("\t")
    );
    await page.fill("#blast-text", rows.join("\n"));
    await page.click("#run-blast");
    await page.waitForFunction(() => document.querySelectorAll("#blast-table tbody tr").length === 500);
    assert.match(await page.locator(".blast-table-pagination").innerText(), /Showing 500 of 1,200 rows/);
    await page.click(".blast-table-pagination button");
    await page.waitForFunction(() => document.querySelectorAll("#blast-table tbody tr").length === 1000);
    await page.click(".blast-table-pagination button");
    await page.waitForFunction(() => document.querySelectorAll("#blast-table tbody tr").length === 1200);
    assert.match(await page.locator(".blast-table-pagination").innerText(), /All 1,200 rows shown/);
    await page.click("#run-blast");
    await page.click('.blast-table-pagination button:has-text("Show all")');
    await page.waitForFunction(() => document.querySelectorAll("#blast-table tbody tr").length === 1200);

    // Edited input discards the results that belonged to the old text.
    await page.fill("#blast-text", tsv);
    assert.equal(await page.locator("#blast-results").isHidden(), true);

    // Ordinary words that are also JavaScript object keys are valid query names.
    await page.fill("#blast-text", ["constructor", "__proto__"].map((id) => tsv.replace(/^q1/, id)).join("\n"));
    await page.click("#run-blast");
    await page.waitForSelector("#blast-results:not([hidden])");
    const [saved] = await Promise.all([page.waitForEvent("download"), page.click("#blast-download-json")]);
    const report = JSON.parse(await readFile(await saved.path(), "utf8"));
    assert.deepEqual(Object.keys(report.grouped).sort(), ["__proto__", "constructor"]);
    await page.close();
  }

  // Taxonomy E-value validation is field-local and prevents analysis.
  {
    const page = await browser.newPage();
    await page.goto(server.baseUrl + "/taxonomy.html");
    await page.fill("#taxonomy-blast-text",
      "q1\tacc1\t3\tGenus species\t99.9\t200\t1\t200\t200\t1e-50\t200\t100");
    await page.locator("#taxonomy-max-evalue").evaluate((input) => { input.value = "abc"; });
    await page.click("#run-taxonomy");
    assert.equal(await page.locator("#taxonomy-results").isHidden(), true);
    assert.equal(await page.locator("#taxonomy-max-evalue").getAttribute("aria-invalid"), "true");
    assert.match(await page.locator('[data-field-validation="taxonomy-max-evalue"]').innerText(), /finite number/i);
    assert.match(await page.locator("#taxonomy-error").innerText(), /Maximum E-value must be a finite number/);
    await page.close();
  }

  // Shared verdict rules are unchanged; the short-query caution appears beside the verdict.
  {
    const page = await browser.newPage();
    const map = [
      "taxid\tscientific_name\trank\tparent_taxid\tfull_lineage",
      "2\tBacteria\tsuperkingdom\t\tBacteria",
      "561\tGenus\tgenus\t2\tBacteria;Genus",
      "562\tGenus species\tspecies\t561\tBacteria;Genus;Genus species"
    ].join("\n");
    await page.goto(server.baseUrl + "/taxonomy.html");
    await page.selectOption("#taxonomy-schema", "blastn_local_v1");
    await page.setInputFiles("#taxonomy-map-file", {
      name: "taxonomy-map.tsv",
      mimeType: "text/tab-separated-values",
      buffer: Buffer.from(map)
    });
    await page.fill("#taxonomy-blast-text",
      "short200\tacc1\t562\tGenus species\t99.9\t200\t1\t200\t200\t1e-50\t200\t100");
    await page.click("#run-taxonomy");
    await page.waitForSelector("#taxonomy-results:not([hidden])");
    const card = page.locator("#taxonomy-query-view .result-card").first();
    assert.match(await card.locator(".verdict-head").innerText(), /Species supported/i);
    assert.match(await card.locator(".partial-sequence-caution").innerText(), /shorter than 500 nt/i);
    await page.fill("#taxonomy-blast-text", "changed");
    assert.equal(await page.locator("#taxonomy-results").isHidden(), true, "edited input discards old verdicts");
    await page.close();
  }

  console.log("Tool-app browser E2E: PASS (stale FASTA results, numeric filters, full BLAST pagination, partial-sequence caution)");
} finally {
  await browser?.close();
  await server?.close();
}
