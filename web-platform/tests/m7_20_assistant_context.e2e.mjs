// M7.20 regression: the legacy assistant page must not load a stored result
// unless the page was opened with an explicit, valid run_id, and a denied run
// must render its honest error instead of an empty visible panel.
//
// Before F1, assistant-context.js silently defaulted to the public demo run on
// every load, causing unrequested /result fetches and breaking the offline
// m7_4_2 / sixteen_s browser suites. Before F3, a 401/403 response added a
// message to a detached list, leaving an empty visible panel.
//
// LOCAL ONLY: the success payload is the committed genuine M7.14.3 snapshot;
// the denial body is an in-page fetch stub. Both are TEST DOUBLES, not live
// provider output, real authorization evidence or a scientific execution.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const WEB = resolve(".");
const PAGE = pathToFileURL(resolve(WEB, "public", "assistant.html")).href;
const SNAPSHOT = readFileSync(resolve(WEB, "public", "preview", "m715-result-snapshot.json"), "utf8");
const RUN = "job_a8817e35d7534d98";

const cases = [
  { label: "no run_id", query: "", status: 200, expectedCalls: 0 },
  { label: "explicit valid run_id", query: `?run_id=${RUN}`, status: 200, expectedCalls: 1 },
  { label: "malformed run_id", query: "?run_id=not-a-run", status: 200, expectedCalls: 0 },
  // Labeled 403 double: proves the honest denial message is rendered.
  { label: "denied run_id (403 test double)", query: `?run_id=${RUN}`, status: 403, expectedCalls: 1, denied: true }
];

const browser = await chromium.launch({ headless: true, args: ["--allow-file-access-from-files"] });
try {
  for (const entry of cases) {
    const context = await browser.newContext();
    await context.addInitScript(({ snapshot, status }) => {
      window.__resultCalls = [];
      const originalFetch = window.fetch;
      window.fetch = function (input, init) {
        const url = typeof input === "string" ? input : (input?.url ?? "");
        if (url.includes("/api/ai/workflows/microbiome/result")) {
          window.__resultCalls.push(url);
          return Promise.resolve(new Response(
            status === 200 ? snapshot : JSON.stringify({ error: "You do not have access to this result.", code: "no_access" }),
            { status, headers: { "Content-Type": "application/json" } }
          ));
        }
        return originalFetch.apply(this, arguments);
      };
    }, { snapshot: SNAPSHOT, status: entry.status });
    const page = await context.newPage();
    await page.goto(`${PAGE}${entry.query}`);
    await page.waitForFunction(() => Boolean(document.getElementById("assistant-context")));
    // Allow the deferred controller one task turn to (not) issue a fetch.
    await page.evaluate(() => new Promise((done) => setTimeout(done, 50)));
    const observed = await page.evaluate(() => ({
      hidden: document.getElementById("assistant-context").hidden,
      calls: window.__resultCalls.slice(),
      text: document.getElementById("assistant-context").textContent
    }));
    assert.equal(observed.calls.length, entry.expectedCalls, `${entry.label}: unexpected result fetches`);
    if (entry.expectedCalls === 0) {
      assert.equal(observed.hidden, true, `${entry.label}: context panel must stay hidden`);
    } else {
      assert.equal(observed.hidden, false, `${entry.label}: context panel must be shown`);
      assert.match(observed.text, new RegExp(RUN), `${entry.label}: panel must report the requested run`);
      if (entry.denied) {
        assert.match(observed.text, /Active research context/, `${entry.label}: heading must be rendered`);
        assert.match(observed.text, /no stored result available \(HTTP 403\)/,
          `${entry.label}: denial message must be visible`);
        assert.match(observed.text, /No value was fabricated/, `${entry.label}: honesty note must be visible`);
        assert.doesNotMatch(observed.text, /702/, `${entry.label}: denied response must not show stored values`);
      } else {
        assert.match(observed.text, /702/, `${entry.label}: genuine stored values must be reported`);
      }
    }
    await context.close();
    console.log(`PASS ${entry.label}: ${entry.expectedCalls} result fetch(es), panel ${observed.hidden ? "hidden" : "shown"}`);
  }
  console.log("M7.20 assistant-context explicit-selection + denial regression: PASS (test doubles only, no live provider)");
} finally {
  await browser.close();
}
