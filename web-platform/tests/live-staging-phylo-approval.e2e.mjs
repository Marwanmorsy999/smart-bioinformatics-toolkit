import assert from "node:assert/strict";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
assert.equal(BASE, "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev");
const FASTA = ">gate_a\nACGTACGTACGTACGTACGT\n>gate_b\nACGTACGTTCGTACGTACGT\n>gate_c\nACGTTCGTACGTACGTACGT\n";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const apiPaths = [];
page.on("request", (request) => {
  try {
    const url = new URL(request.url());
    if (url.origin === new URL(BASE).origin && url.pathname.startsWith("/api/")) apiPaths.push(url.pathname);
  } catch {}
});

try {
  await page.goto(BASE + "/phylo.html", { waitUntil: "domcontentloaded" });
  await page.fill("#phylo-fasta-text", FASTA);
  assert.equal(await page.locator("#phylo-run").isEnabled(), true,
    "a public visitor should be able to run after local input validation");
  assert.equal(await page.locator("#phylo-run").isVisible(), true);
  assert.match(await page.locator(".view-head").innerText(), /No sign-in/i);
  const nav = await page.locator("#primary-nav").innerText();
  assert.doesNotMatch(nav, /workspace|workbench|history/i);
  assert.equal(apiPaths.some((path) => path.includes("/api/auth/")), false);
  assert.equal(apiPaths.some((path) => path.includes("/api/providers/galaxy")), false);
  assert.equal(apiPaths.some((path) => path.includes("/api/ai/workflows/phylo/run")), false,
    "opening the tool and validating input must not submit a job");

  const gate = await page.evaluate(async (fastaText) => {
    const response = await fetch("/api/ai/workflows/phylo/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fasta_text: fastaText, filename: "gate-check.fasta", objective: "Public gate check" })
    });
    const body = await response.json();
    return { status: response.status, code: body?.code ?? body?.error_code ?? null };
  }, FASTA);
  assert.equal(gate.status, 400);
  assert.equal(gate.code, "approval_required",
    "the Run action must provide the explicit one-click consent fields; an unapproved request is denied");
  assert.equal(apiPaths.filter((path) => path.includes("/api/providers/galaxy")).length, 0);

  // The Research Assistant must load the direct Galaxy workflow controller
  // from its versioned module graph. Opening chat itself must not start a job.
  const assistantRequestStart = apiPaths.length;
  await page.goto(BASE + "/research-assistant.html", { waitUntil: "domcontentloaded" });
  const assistantScript = await page.locator('script[type="module"][src*="research-assistant.js"]').getAttribute("src");
  // Any cache-busting version is fine; pinning one exact value broke this gate
  // on every unrelated assistant release.
  assert.match(assistantScript ?? "", /research-assistant\.js\?v=[A-Za-z0-9-]+$/);
  await page.waitForFunction(() => performance.getEntriesByType("resource")
    .some((entry) => entry.name.includes("assistant-phylo-workflow.js?v=assistant-chat-phylo-run-20261221-1")),
  null, { timeout: 15000 });
  const helperModule = await page.evaluate(async () => {
    const response = await fetch("/js/assistant-phylo-workflow.js?v=assistant-chat-phylo-run-20261221-1");
    return { ok: response.ok, text: await response.text() };
  });
  assert.equal(helperModule.ok, true);
  assert.match(helperModule.text, /approved: true/);
  assert.match(helperModule.text, /consent_granted: true/);
  assert.match(helperModule.text, /resume_provider_job_id/);
  const assistantApiPaths = apiPaths.slice(assistantRequestStart);
  assert.equal(assistantApiPaths.some((path) => path.includes("/api/ai/workflows/phylo/run")), false,
    "opening public assistant chat must never start a Galaxy workflow");
  assert.equal(assistantApiPaths.some((path) => path.includes("/api/providers/galaxy")), false);

  console.log("LIVE_STAGING_PHYLO_PUBLIC_RUN_GATE " + JSON.stringify({
    sign_in_required: false,
    workspace_required: false,
    local_fasta_validation: "passed",
    run_button_visible_and_enabled: true,
    unapproved_worker_request: gate,
    assistant_phylo_module_loaded: true,
    galaxy_requests_before_user_click: 0,
    galaxy_job_submitted: false
  }));
} finally {
  await page.close();
  await browser.close();
}
