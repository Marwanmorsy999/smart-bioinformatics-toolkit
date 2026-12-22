// M7.3 real Chromium Playwright E2E (plain node script; uses the `playwright`
// devDependency already present in this project).
// Journey updated for the simplified public phylogenetics page: the hidden
// plan/approval screen was removed (096884e, a935494) and the page now offers
// one public run action. The journey therefore covers the real public surface:
// FASTA upload validation, one-click run enablement, single-sequence
// fail-closed routing to 16S, honest degradation when no workflow backend is
// reachable, and real Newick tree rendering through the module API.
// OFFLINE: the loopback static server serves public/ only; no API, Galaxy or
// provider call is made and no result is fabricated.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { chromium } from "playwright";
import { startStaticServer } from "./helpers/static-server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const NEWICK = "((A:0.1,B:0.1):0.2,C:0.3);";
const FASTA = ">A\nACGTACGTACGT\n>B\nACGTACGTTCGT\n>C\nACGTTCGTACGT\n";
const SINGLE = ">only_taxon\nACGTACGTACGT\n";

let staticServer;
let browser;
try {
  staticServer = await startStaticServer(resolve(HERE, "../public"));
  const PAGE = `${staticServer.baseUrl}/phylo.html`;
  browser = await chromium.launch({ headless: true });

  // Journey 1 — a real file upload validates and enables the one-click run.
  {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(PAGE);
    assert.match(await page.locator("h1").innerText(), /Build a phylogenetic tree/);
    assert.equal(await page.locator("#phylo-run").isDisabled(), true, "no input yet: run must stay disabled");
    await page.setInputFiles("#phylo-file", { name: "phylo.fasta", mimeType: "text/plain", buffer: Buffer.from(FASTA) });
    await page.waitForFunction(() => !document.getElementById("phylo-run")?.disabled, null, { timeout: 5000 });
    assert.equal(await page.locator("#phylo-fasta-text").inputValue(), FASTA);
    const stats = await page.locator("#phylo-fasta-stats").innerText();
    assert.match(stats, /Records: 3/);
    assert.match(stats, /Valid multi-FASTA/i);
    assert.notEqual((await page.locator("#phylo-objective").inputValue()).trim(), "", "a default objective is prefilled for the public journey");
    assert.match(await page.locator("#phylo-status").innerText(), /FASTA ready/);
    assert.deepEqual(errors, []);
    await page.close();
  }

  // Journey 2 — one sequence fails closed and routes to 16S identification.
  {
    const page = await browser.newPage();
    await page.goto(PAGE);
    await page.setInputFiles("#phylo-file", { name: "one.fasta", mimeType: "text/plain", buffer: Buffer.from(SINGLE) });
    await page.waitForFunction(() => !document.getElementById("phylo-identify-link")?.hidden, null, { timeout: 5000 });
    assert.equal(await page.locator("#phylo-run").isDisabled(), true, "single-sequence input must not enable phylogenetics");
    assert.match(await page.locator("#phylo-fasta-stats").innerText(), /Single sequence/);
    await page.close();
  }

  // Journey 3 — clicking Run with no workflow backend degrades honestly and
  // keeps the run control recoverable; no tree and no result is claimed.
  {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(PAGE);
    await page.fill("#phylo-fasta-text", FASTA);
    await page.waitForFunction(() => !document.getElementById("phylo-run")?.disabled, null, { timeout: 5000 });
    await page.click("#phylo-run");
    await page.waitForFunction(() => /workflow service could not be reached|No result is available/i.test(
      document.getElementById("phylo-status")?.textContent ?? ""
    ), null, { timeout: 8000 });
    assert.equal(await page.locator("#phylo-tree svg").count(), 0, "no tree without a verified provider response");
    assert.equal(await page.locator("#phylo-run").isDisabled(), false, "honest failure must keep the run control recoverable");
    assert.deepEqual(errors, []);
    await page.close();
  }

  // Journey 4 — real Newick text renders an interactive tree via the module API.
  {
    const page = await browser.newPage();
    await page.goto(PAGE);
    await page.evaluate((nwk) => window.__phylo.renderTree(nwk, document.getElementById("phylo-tree")), NEWICK);
    assert.equal(await page.locator("#phylo-tree svg").count(), 1);
    for (const tip of ["A", "B", "C"]) {
      assert.equal(await page.locator("#phylo-tree svg text", { hasText: tip }).count(), 1);
    }
    await page.screenshot({ path: resolve(HERE, "../test-results/m7_3_phylo_page.png"), fullPage: true });
    await page.close();
  }

  // Journey 5 — UTF-8 byte cap blocks oversize submissions before Run.
  {
    const page = await browser.newPage();
    const suffix = "é".repeat(11000);
    const huge = ">A" + suffix + "\nACGTACGTACGT\n>B" + suffix + "\nACGTACGTACGT\n>C" + suffix + "\nACGTACGTACGT\n";
    assert.ok(huge.length < 65536, "UTF-16 character count remains below the limit");
    assert.ok(Buffer.byteLength(huge, "utf8") > 65536, "UTF-8 bytes exceed the server limit");
    await page.goto(PAGE);
    await page.fill("#phylo-fasta-text", huge);
    const stats = await page.locator("#phylo-fasta-stats").innerText();
    assert.match(stats, /Input size: [0-9,]+ \/ 65,536 bytes/);
    assert.match(stats, /server limit is 65,536 bytes/);
    assert.equal(await page.locator("#phylo-run").isDisabled(), true);
    await page.close();
  }

  // Journey 6 — identical sequences are informational, not a validation block.
  {
    const page = await browser.newPage();
    const identical = ">A\nACGTACGTACGT\n>B\nACGTACGTACGT\n>C\nACGTACGTACGT\n";
    await page.goto(PAGE);
    await page.fill("#phylo-fasta-text", identical);
    const stats = await page.locator("#phylo-fasta-stats").innerText();
    assert.match(stats, /All sequences are identical/);
    assert.equal(await page.locator("#phylo-run").isDisabled(), false);
    await page.close();
  }

  console.log("M7.3 browser E2E: PASS (upload validation, one-click enablement, 16S routing, honest offline failure, tree SVG, screenshot)");
} finally {
  await browser?.close();
  await staticServer?.close();
}
