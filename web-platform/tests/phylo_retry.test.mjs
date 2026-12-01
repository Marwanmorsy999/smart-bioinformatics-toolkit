// Regression: a phylogenetics run that returns an honest SERVER-ERROR response
// (not a network failure) must not leave #phylo-run permanently disabled.
// Failure recovery requires the researcher to be able to retry; the approval
// checkbox still gates re-submission and the server re-checks `approved`.
// OFFLINE: every fetch is stubbed; no Galaxy call, no scientific execution.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = "file://" + resolve(HERE, "../public/phylo.html").replace(/\\/g, "/");
const FASTA = ">taxon_a\nACGTACGTACG\n>taxon_b\nACGTACGTTCG\n>taxon_c\nACGTTCGTACG\n";

let browser;
before(async () => { browser = await chromium.launch({ headless: true, args: ["--allow-file-access-from-files"] }); });
after(async () => { await browser?.close(); });

test("server-error run re-enables submission; approval still required", async () => {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.fetch = async (input) => {
      const url = String(input);
      const json = (value, status = 200) => new Response(JSON.stringify(value), {
        status, headers: { "Content-Type": "application/json" }
      });
      if (url.includes("/api/providers/galaxy/capabilities")) return json({ capabilities: { tools: [] } });
      // Honest server failure: NOT a network error, NOT a fabricated result.
      if (url.includes("/api/ai/workflows/phylo/run")) {
        return json({ error: "Galaxy provider unavailable. No outputs are claimed.", workflow_completed: false }, 503);
      }
      return json({ error: "stub_not_found" }, 404);
    };
  });
  await page.goto(PAGE);
  await page.fill("#phylo-fasta-text", FASTA);
  await page.click("#phylo-plan");
  await page.waitForFunction(() => document.querySelectorAll("#phylo-plan-steps li").length === 7);
  await page.check("#phylo-approve-check");
  assert.equal(await page.locator("#phylo-run").isDisabled(), false, "approved run starts enabled");
  await page.click("#phylo-run");
  await page.waitForSelector("#phylo-results:not([hidden])");
  // Honest failure surfaced, no fabricated tree...
  assert.equal(await page.locator("#phylo-tree svg").count(), 0);
  assert.match(await page.locator("#phylo-status").innerText(), /No outputs are claimed|could not produce verified results/i);
  // ...and the submit button is NOT left stuck disabled; retry remains possible
  // because approval is still checked and the server re-checks it.
  assert.equal(await page.locator("#phylo-run").isDisabled(), false, "server-error run must re-enable submission");
  assert.equal(await page.locator("#phylo-approve-check").isChecked(), true);
  assert.deepEqual(errors, []);
  await page.close();
});
