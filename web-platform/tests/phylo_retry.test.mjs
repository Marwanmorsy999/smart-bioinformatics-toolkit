// Regression: a phylogenetics run that returns an honest SERVER-ERROR response
// (not a network failure) must not leave #phylo-run permanently disabled.
// Failure recovery requires the researcher to be able to retry after a returned
// provider error; a fresh click is the next explicit run request.
// OFFLINE: every fetch is stubbed; no Galaxy call, no scientific execution.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startStaticServer } from "./helpers/static-server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let PAGE;
let staticServer;
const FASTA = ">taxon_a\nACGTACGTACG\n>taxon_b\nACGTACGTTCG\n>taxon_c\nACGTTCGTACG\n";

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

test("server-error run re-enables submission; approval still required", async () => {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.fetch = async (input, init = {}) => {
      const url = String(input);
      const json = (value, status = 200) => new Response(JSON.stringify(value), {
        status, headers: { "Content-Type": "application/json" }
      });
      if (url.includes("/api/providers/galaxy/capabilities")) return json({ capabilities: { tools: [] } });
      // Honest server failure: NOT a network error, NOT a fabricated result.
      if (url.includes("/api/ai/workflows/phylo/run")) {
        window.__lastRequestBody = JSON.parse(init.body);
        return json({ error: "Galaxy provider unavailable. No outputs are claimed.", workflow_completed: false }, 503);
      }
      return json({ error: "stub_not_found" }, 404);
    };
  });
  await page.goto(PAGE);
  const cryptoReady = await page.evaluate(() => ({
    secure: window.isSecureContext,
    digest: typeof window.crypto?.subtle?.digest
  }));
  assert.equal(cryptoReady.secure, true, `secure browser origin required: ${JSON.stringify(cryptoReady)}`);
  assert.equal(cryptoReady.digest, "function", "Web Crypto SHA-256 must be available on the browser test origin");
  await page.fill("#phylo-fasta-text", FASTA);
  assert.equal(await page.locator("#phylo-run").isDisabled(), false, "valid public FASTA enables the one-click run");
  await page.click("#phylo-run");
  await waitForPhyloOutcome(page, errors);
  // Honest failure surfaced, no fabricated tree...
  assert.equal(await page.locator("#phylo-tree svg").count(), 0);
  assert.match(await page.locator("#phylo-status").innerText(), /No outputs are claimed|could not produce verified results/i);
  // ...and the submit button is NOT left stuck disabled; retry remains possible
  // because approval is still checked and the server re-checks it.
  assert.equal(await page.locator("#phylo-run").isDisabled(), false, "server-error run must re-enable submission");
  const posted = await page.evaluate(() => window.__lastRequestBody ?? null);
  assert.equal(posted?.approved, true);
  assert.equal(posted?.consent_granted, true);
  assert.deepEqual(errors, []);
  await page.close();
});
