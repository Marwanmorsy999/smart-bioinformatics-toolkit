import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
const APPROVED_BASE = "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev";
if (BASE !== APPROVED_BASE) {
  throw new Error("Refusing to run against anything except the approved staging Worker.");
}

const email = "sba-16s-gate-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const apiRequests = [];
const externalHosts = [];

page.on("request", (request) => {
  try {
    const url = new URL(request.url());
    if (url.origin === new URL(BASE).origin && url.pathname.startsWith("/api/")) {
      apiRequests.push({ method: request.method(), path: url.pathname });
    } else if (url.origin !== new URL(BASE).origin) {
      externalHosts.push(url.hostname);
    }
  } catch {
    // Ignore malformed/non-HTTP request URLs; no secret values are recorded.
  }
});

// The plan explanation is optional. Keep this acceptance test focused on the
// live deterministic plan and server approval gate, not a second paid model call.
await page.route("**/api/assistant/chat", (route) => route.fulfill({
  status: 503,
  contentType: "application/json",
  body: JSON.stringify({ generated: false, available: false, reason: "acceptance_test_optional_explanation_disabled" })
}));

try {
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging 16S Approval QA");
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

  await page.goto(BASE + "/16s.html", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() =>
    document.getElementById("blast-history-status")?.textContent
      ?.includes("No saved 16S searches") === true,
    null, { timeout: 20000 });
  assert.equal(await page.locator("#blast-history-list li").count(), 0,
    "A new researcher must see only their own empty account history.");
  assert.equal(await page.locator("#submit-blast").isDisabled(), true);
  assert.equal(await page.locator("#create-request").isDisabled(), true);

  await page.click("#load-example");
  await page.click("#validate-fasta");
  await page.waitForFunction(() => {
    const node = document.getElementById("input-info");
    return node && !node.hidden && node.textContent.includes("SHA-256");
  }, null, { timeout: 15000 });
  assert.equal(await page.locator("#create-request").isEnabled(), true);

  const createResponsePromise = page.waitForResponse((response) => {
    try {
      return new URL(response.url()).pathname === "/api/ai/requests"
        && response.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 60000 });
  await page.click("#create-request");
  const createResponse = await createResponsePromise;
  assert.equal(createResponse.status(), 200, "The authenticated 16S request/plan endpoint must return HTTP 200.");
  await page.waitForSelector("#plan-view:not([hidden])", { timeout: 30000 });
  const planText = await page.locator("#plan-view").innerText();
  assert.match(planText, /ncbi\.blastn/i);
  assert.match(planText, /16S_ribosomal_RNA/);
  assert.match(planText, /External egress\s*yes/i);
  assert.match(planText, /not an approval/i);
  assert.equal(await page.locator("#approve-plan").isDisabled(), true);
  assert.equal(await page.locator("#submit-blast").isDisabled(), true);

  await page.check("#approve-check");
  assert.equal(await page.locator("#approve-plan").isEnabled(), true);
  assert.equal(await page.locator("#submit-blast").isDisabled(), true);

  const approvalResponsePromise = page.waitForResponse((response) => {
    try {
      const url = new URL(response.url());
      return url.pathname.startsWith("/api/ai/plans/")
        && url.pathname.endsWith("/approve")
        && response.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 60000 });
  await page.click("#approve-plan");
  const approvalResponse = await approvalResponsePromise;
  assert.equal(approvalResponse.status(), 200, "The explicit approval/consent endpoint must return HTTP 200.");
  const approval = await approvalResponse.json();
  assert.equal(typeof approval.blast_consent?.token, "string");
  assert.ok(approval.blast_consent.token.startsWith("consent_"));
  assert.equal(approval.blast_consent.database, "rRNA_typestrains/16S_ribosomal_RNA");
  assert.equal(approval.blast_consent.program, "blastn");
  await page.waitForFunction(() => {
    const node = document.getElementById("consent-view");
    return node && !node.hidden && node.textContent.includes("Consent issued");
  }, null, { timeout: 20000 });

  const consentText = await page.locator("#consent-view").innerText();
  assert.match(consentText, /token value intentionally not displayed/i);
  assert.match(consentText, /rRNA_typestrains\/16S_ribosomal_RNA/);
  assert.match(consentText, /blastn/);
  assert.equal(/consent_[a-f0-9]{32}/i.test(consentText), false);
  assert.equal(await page.locator("#submit-blast").isEnabled(), true,
    "Consent makes the explicit Submit button available, but does not submit by itself.");

  // A fresh QA account must still have no BLAST submission after plan approval.
  const history = await page.evaluate(async () => {
    const response = await fetch("/api/blast/history", { credentials: "same-origin" });
    const body = await response.json();
    return { status: response.status, count: body?.count, submissions: body?.submissions };
  });
  assert.equal(history.status, 200);
  assert.equal(history.count, 0);
  assert.deepEqual(history.submissions, []);
  assert.ok(apiRequests.some((item) => item.method === "GET" && item.path === "/api/blast/history"),
    "The 16S screen must load authenticated account history automatically.");

  // UI-only synthetic fixture: exercise list rendering/resume without writing
  // a D1 row, submitting FASTA, or making any NCBI/provider request.
  const fixtureRid = "MOCKHISTORY000001";
  await page.route("**/api/blast/history", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      submissions: [{ rid: fixtureRid, status: "complete", created_at: "2026-12-14T12:00:00.000Z" }],
      count: 1,
      mock: true
    })
  }));
  await page.route("**/api/blast/results/" + fixtureRid + "*", (route) => route.fulfill({
    status: 404,
    contentType: "application/json",
    body: JSON.stringify({ error: "Synthetic UI fixture has no cached result.", code: "not_found" })
  }));
  await page.route("**/api/blast/status/" + fixtureRid + "*", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ status: "failed", fixture: "synthetic-ui-only" })
  }));
  await page.click("#blast-history-refresh");
  await page.waitForSelector("#blast-history-list [data-blast-history-rid=\"" + fixtureRid + "\"]", { timeout: 15000 });
  const historyEntry = await page.locator("#blast-history-list [data-blast-history-rid=\"" + fixtureRid + "\"]").innerText();
  assert.match(historyEntry, /MOCKHISTORY000001/);
  assert.match(historyEntry, /Resume/);
  const cachedReadPromise = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/blast/results/" + fixtureRid
    && response.request().method() === "GET");
  const statusReadPromise = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/blast/status/" + fixtureRid
    && response.request().method() === "GET");
  await page.click("#blast-history-list [data-blast-history-rid=\"" + fixtureRid + "\"]");
  const [cachedRead, statusRead] = await Promise.all([cachedReadPromise, statusReadPromise]);
  assert.equal(cachedRead.status(), 404, "A missing cached fixture must fall back to a read-only RID status check.");
  assert.equal(statusRead.status(), 200);
  assert.equal(await page.locator("#submit-blast").isDisabled(), true);

  const blastPosts = apiRequests.filter((item) => item.method === "POST" && item.path === "/api/blast/submit");
  assert.deepEqual(blastPosts, [], "The workflow must stop before the NCBI submit endpoint.");
  assert.deepEqual(externalHosts, [], "The browser must not contact NCBI or another external host.");
  assert.ok(apiRequests.some((item) => item.method === "POST" && item.path === "/api/ai/requests"));
  assert.ok(apiRequests.some((item) => item.method === "POST" && item.path.startsWith("/api/ai/plans/") && item.path.endsWith("/approve")));

  console.log("LIVE_STAGING_16S_APPROVAL_GATE " + JSON.stringify({
    authentication: "server-verified human session",
    local_fasta_validation: "passed",
    deterministic_plan: "ncbi.blastn / rRNA_typestrains/16S_ribosomal_RNA",
    explicit_approval: "passed",
    single_use_consent: "issued; token not logged or exposed in UI",
    blast_history_after_approval: history.count,
    account_history_ui: "owner-scoped empty state and synthetic resume control passed",
    read_only_resume_fixture: "cached result GET then RID status GET; no submission",
    blast_submit_posts: blastPosts.length,
    browser_external_hosts: externalHosts.length,
    submission_performed: false
  }));
} finally {
  await context.close();
  await browser.close();
}
