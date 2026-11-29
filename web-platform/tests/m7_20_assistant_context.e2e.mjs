// M7.20 regression: the legacy assistant page must not load a stored result
// unless the page was opened with an explicit, valid run_id. Before this fix
// assistant-context.js silently defaulted to the public demo run, which caused
// unrequested /result fetches on every assistant page load and made the
// offline browser suites (m7_4_2, sixteen_s) fail with unexpected fetches.
//
// LOCAL ONLY: the result payload is the committed genuine M7.14.3 snapshot,
// served by an in-page fetch stub. It is not a live provider or auth proof.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const WEB = resolve(".");
const PAGE = pathToFileURL(resolve(WEB, "public", "assistant.html")).href;
const SNAPSHOT = readFileSync(resolve(WEB, "public", "preview", "m715-result-snapshot.json"), "utf8");
const RUN = "job_a8817e35d7534d98";

const browser = await chromium.launch({ headless: true, args: ["--allow-file-access-from-files"] });
try {
  for (const [label, query, expectedCalls] of [
    ["no run_id", "", 0],
    ["explicit valid run_id", `?run_id=${RUN}`, 1],
    ["malformed run_id", "?run_id=not-a-run", 0]
  ]) {
    const context = await browser.newContext();
    await context.addInitScript((snapshot) => {
      window.__resultCalls = [];
      const originalFetch = window.fetch;
      window.fetch = function (input, init) {
        const url = typeof input === "string" ? input : (input?.url ?? "");
        if (url.includes("/api/ai/workflows/microbiome/result")) {
          window.__resultCalls.push(url);
          return Promise.resolve(new Response(snapshot, {
            status: 200, headers: { "Content-Type": "application/json" }
          }));
        }
        return originalFetch.apply(this, arguments);
      };
    }, SNAPSHOT);
    const page = await context.newPage();
    await page.goto(`${PAGE}${query}`);
    await page.waitForFunction(() => Boolean(document.getElementById("assistant-context")));
    // Allow the deferred controller one task turn to (not) issue a fetch.
    await page.evaluate(() => new Promise((done) => setTimeout(done, 50)));
    const observed = await page.evaluate(() => ({
      hidden: document.getElementById("assistant-context").hidden,
      calls: window.__resultCalls.slice(),
      text: document.getElementById("assistant-context").textContent
    }));
    assert.equal(observed.calls.length, expectedCalls, `${label}: unexpected result fetches`);
    if (expectedCalls === 0) {
      assert.equal(observed.hidden, true, `${label}: context panel must stay hidden`);
    } else {
      assert.equal(observed.hidden, false, `${label}: context panel must be shown`);
      assert.match(observed.text, new RegExp(RUN), `${label}: panel must report the requested run`);
      assert.match(observed.text, /702/, `${label}: genuine stored values must be reported`);
    }
    await context.close();
    console.log(`PASS ${label}: ${expectedCalls} result fetch(es), panel ${expectedCalls ? "shown" : "hidden"}`);
  }
  console.log("M7.20 assistant-context explicit-selection regression: PASS (snapshot test double, no live provider)");
} finally {
  await browser.close();
}
