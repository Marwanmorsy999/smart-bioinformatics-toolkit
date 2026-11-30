// M7.22A workbench browser smoke script.
//
// Run with a locally served app (preferred: `npx wrangler dev --local --port 8787`
// from web-platform). BASE_URL may be overridden, e.g. for a python static
// server: `BASE_URL=http://127.0.0.1:8000 node tests/workbench.e2e.mjs`.
// Screenshots are written to evidence-m7-22a/. The script never injects a
// token, a fake run or a fake result; it exercises only local metadata and the
// real, possibly unavailable, APIs.

import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8787";
const EVIDENCE = new URL("../evidence-m7-22a/", import.meta.url);
mkdirSync(EVIDENCE, { recursive: true });
const shot = (name) => fileURLToPath(new URL(name, EVIDENCE));

const sha = "b".repeat(64);
const notes = [];
const note = (line) => { notes.push(line); console.log(line); };

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
page.on("pageerror", (error) => errors.push(`JS exception: ${error.message}`));

await page.goto(`${BASE}/workbench.html`, { waitUntil: "networkidle" });
await page.evaluate(() => localStorage.removeItem("m74_workspace_local_v1"));
await page.reload({ waitUntil: "networkidle" });
note(`home status: ${await page.locator("#wb-status").innerText()}`);
await page.screenshot({ path: shot("home-desktop.png"), fullPage: true });

// Create a real local project through the UI; no analysis is executed.
await page.click("#wb-new-project");
await page.fill("#wb-project-name", "E2E isolate panel");
await page.fill("#wb-project-objective", "Compare isolate panels before approval");
await page.click("#wb-project-create");
// Workers assets serves the page at /workbench (clean URL) after a 307.
await page.waitForURL(/\?project=/);
await page.waitForSelector("#wb-project:not([hidden])");
note(`created project url: ${page.url()}`);
await page.screenshot({ path: shot("project-desktop.png"), fullPage: true });

for (const view of ["datasets", "analyses", "plans", "results", "activity", "overview"]) {
  await page.click(`.wb-tab[data-view="${view}"]`);
  await page.waitForFunction((v) => !document.getElementById(`wb-tab-${v}`).hidden, view);
  note(`opened tab: ${view}`);
}

await page.click('.wb-tab[data-view="datasets"]');
await page.fill("#wb-ds-filename", "e2e_panel.fasta");
await page.fill("#wb-ds-sha256", sha);
await page.click("#wb-ds-register");
await page.waitForFunction(() => document.querySelectorAll("#wb-datasets-body tr").length > 0);
note(`dataset rows: ${await page.locator("#wb-datasets-body tr").count()}`);

await page.click('.wb-tab[data-view="plans"]');
await page.fill("#wb-plan-id", "not_a_plan_id");
await page.click("#wb-plan-inspect");
note(`client plan validation: ${await page.locator("#wb-plan-output").innerText()}`);
await page.fill("#wb-plan-id", "plan_0123456789abcdef");
await page.click("#wb-plan-inspect");
await page.waitForFunction(() => document.querySelector("#wb-plan-output").textContent.length > 0);
note(`plan API response: ${await page.locator("#wb-plan-output").innerText()}`);

await page.click('.wb-tab[data-view="results"]');
await page.fill("#wb-results-run-input", "javascript:alert(1)");
await page.click("#wb-results-open");
note(`result validation: ${await page.locator("#wb-results-note").innerText()}`);

// Clearly labelled sample carries real-shaped run records for the detail view.
await page.click("#wb-back");
await page.click("#wb-open-sample");
await page.waitForSelector("#wb-project:not([hidden])");
await page.click('.wb-tab[data-view="analyses"]');
await page.waitForFunction(() => !document.getElementById("wb-tab-analyses").hidden);
await page.locator("#wb-runs-body button").first().click();
await page.waitForSelector("#wb-run-detail:not([hidden])");
note(`run detail fields: ${await page.locator("#wb-run-fields dd").count()}`);
await page.click("#wb-recovery-load");
await page.waitForSelector("#wb-recovery-output:not([hidden])");
note(`recovery response: ${(await page.locator("#wb-recovery-output").innerText()).split("\n")[0]}`);

await page.setViewportSize({ width: 980, height: 914 });
await page.waitForTimeout(300);
await page.screenshot({ path: shot("tablet.png"), fullPage: true });
await page.click('.wb-tab[data-view="assistant"]');
note(`tablet assistant banner: ${await page.locator("#wb-assistant-banner").innerText()}`);

await page.setViewportSize({ width: 390, height: 844 });
await page.click(".nav-toggle");
note(`mobile nav expanded: ${await page.locator(".nav-toggle").getAttribute("aria-expanded")}`);
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
note(`mobile horizontal overflow px: ${overflow}`);
await page.screenshot({ path: shot("mobile.png"), fullPage: true });

const jsErrors = errors.filter((entry) => entry.startsWith("JS exception"));
note(`JS exceptions: ${jsErrors.length ? jsErrors.join(" | ") : "none"}`);
note(`network errors (expected when auth/DB/ids unavailable): ${errors.length - jsErrors.length}`);
await browser.close();
