// M7.20 regression (updated for the canonical assistant route): assistant.html
// is a legacy route. It must forward to research-assistant.html in a real
// browser and preserve the query string and fragment, so saved links such as
// assistant.html?run_id=job_... keep working. The chat itself lives only at
// research-assistant.html.
//
// LOCAL ONLY: no provider is contacted; this test only observes navigation.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const WEB = resolve(".");
const PAGE = pathToFileURL(resolve(WEB, "public", "assistant.html")).href;
const RUN = "job_a8817e35d7534d98";

const cases = [
  { label: "no query", query: "" },
  { label: "explicit run_id", query: `?run_id=${RUN}` },
  { label: "fragment only", query: "#exports" },
  { label: "query + fragment", query: `?run_id=${RUN}&view=assistant#exports` }
];

const browser = await chromium.launch({ headless: true, args: ["--allow-file-access-from-files"] });
try {
  for (const entry of cases) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(PAGE + entry.query);
    await page.waitForURL(/research-assistant\.html/, { timeout: 10000 });
    const landed = new URL(page.url());
    const expected = new URL(entry.query || "", PAGE);
    assert.equal(landed.pathname.split("/").pop(), "research-assistant.html", `${entry.label}: canonical page`);
    assert.equal(landed.search, expected.search, `${entry.label}: query preserved`);
    assert.equal(landed.hash, expected.hash, `${entry.label}: fragment preserved`);
    console.log(`PASS redirect ${entry.label} -> ${landed.pathname}${landed.search}${landed.hash}`);
    await context.close();
  }
} finally {
  await browser.close();
}
