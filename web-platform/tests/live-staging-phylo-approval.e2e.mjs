import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
if (BASE !== "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev") {
  throw new Error("Refusing to run against anything except the approved staging Worker.");
}
const FASTA = ">gate_a\nACGTACGTACGTACGTACGT\n>gate_b\nACGTACGTTCGTACGTACGT\n>gate_c\nACGTTCGTACGTACGTACGT\n";
const email = "sba-phylo-gate-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const apiPaths = [];

page.on("request", (request) => {
  try {
    const url = new URL(request.url());
    if (url.origin === new URL(BASE).origin && url.pathname.startsWith("/api/")) {
      apiPaths.push(url.pathname);
    }
  } catch {}
});

try {
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging Phylogenetics Approval QA");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  await page.waitForFunction(() => /Signed in as .*server-verified/.test(
    document.getElementById("wb-session-identity")?.textContent || ""
  ), null, { timeout: 30000 });

  const identity = await page.evaluate(async () => {
    const response = await fetch("/api/assistant/identity", { credentials: "same-origin" });
    const body = await response.json();
    return { status: response.status, authenticated: body?.authenticated === true, mode: body?.mode };
  });
  assert.deepEqual(identity, { status: 200, authenticated: true, mode: "human_session" });

  await page.goto(BASE + "/phylo.html", { waitUntil: "domcontentloaded" });
  await page.fill("#phylo-fasta-text", FASTA);
  await page.click("#phylo-plan");
  await page.waitForSelector("#phylo-plan-view:not([hidden])");
  await page.waitForFunction(() => document.querySelectorAll("#phylo-plan-steps li").length === 7);
  const plan = await page.locator("#phylo-plan-steps").innerText();
  assert.match(plan, /MAFFT/);
  assert.match(plan, /IQ-TREE/);
  assert.match(plan, /exact tool id and version checked by the server after approval/i);
  assert.match(await page.locator("#phylo-status").innerText(), /No provider request has been made/i);
  assert.equal(await page.locator("#phylo-run").isDisabled(), true);
  const before = apiPaths.filter((path) => path.includes("/api/providers/galaxy") || path.includes("/api/ai/workflows/phylo/"));
  assert.deepEqual(before, [], "Plan inspection must not call Galaxy or the workflow API.");

  await page.check("#phylo-approve-check");
  assert.equal(await page.locator("#phylo-run").isEnabled(), true);
  assert.deepEqual(
    apiPaths.filter((path) => path.includes("/api/providers/galaxy") || path.includes("/api/ai/workflows/phylo/")),
    [],
    "Selecting consent must not start or submit a workflow."
  );

  const gate = await page.evaluate(async (fastaText) => {
    const response = await fetch("/api/ai/workflows/phylo/run", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fasta_text: fastaText, filename: "gate-check.fasta", objective: "Approval gate check" })
    });
    const body = await response.json();
    return { status: response.status, code: body?.code ?? body?.error_code ?? null };
  }, FASTA);
  assert.ok(
    (gate.status === 400 && gate.code === "approval_required")
      || (gate.status === 403 && gate.code === "provider_disabled"),
    "The live Worker must deny execution before creating a provider adapter: " + JSON.stringify(gate)
  );
  assert.equal(apiPaths.filter((path) => path.includes("/api/providers/galaxy")).length, 0);

  console.log("LIVE_STAGING_PHYLO_APPROVAL_GATE " + JSON.stringify({
    authentication: "server-verified human session",
    local_plan: "passed; seven workflow steps",
    capability_discovery_before_approval: false,
    selecting_consent_submitted_workflow: false,
    unapproved_worker_request: gate,
    browser_galaxy_requests: 0,
    galaxy_key_accessed: false,
    galaxy_job_submitted: false
  }));
} finally {
  await context.close();
  await browser.close();
}
