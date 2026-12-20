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
  // Validation runs automatically on input; the legacy manual Validate button
  // is hidden in the current one-click 16S page.
  assert.equal(await page.locator("#validate-fasta").isHidden(), true);
  await page.waitForFunction(() => {
    const node = document.getElementById("input-info");
    return node && !node.hidden && node.textContent.includes("SHA-256");
  }, null, { timeout: 15000 });
  assert.equal(await page.locator("#run-identification").isEnabled(), true);
  assert.equal(await page.locator("#submit-blast").isDisabled(), true,
    "Loading the example must not enable or trigger NCBI submission by itself.");

  // The public 16S page is one-click: clicking Run would submit to NCBI. Keep
  // this gate non-submitting by exercising the same authenticated request and
  // explicit approval/consent APIs directly without clicking Run or posting to
  // /api/blast/submit.
  const consentGate = await page.evaluate(async () => {
    const fasta = document.getElementById("fasta-text")?.value ?? "";
    const objective = document.getElementById("objective")?.value?.trim()
      || "Identify taxa for these 16S rRNA sequences using BLASTN";
    const createResponse = await fetch("/api/ai/requests", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ text: objective, fasta, filename: "example-input.fasta" })
    });
    const created = await createResponse.json().catch(() => ({}));
    if (!createResponse.ok || !created?.plan_id) {
      return { create_status: createResponse.status };
    }
    const step = created?.plan?.steps?.[0] ?? {};
    const approvalResponse = await fetch(`/api/ai/plans/${encodeURIComponent(created.plan_id)}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        approvals: [{ step_id: "step_1", approved: true, consent_granted: true }],
        consents: ["external-blast"]
      })
    });
    const approval = await approvalResponse.json().catch(() => ({}));
    const token = typeof approval?.blast_consent?.token === "string"
      ? approval.blast_consent.token : null;
    return {
      create_status: createResponse.status,
      approval_status: approvalResponse.status,
      plan_intent: created?.plan?.intent ?? null,
      plan_tool_id: step.tool_id ?? null,
      plan_database: step.params?.database ?? null,
      plan_program: step.params?.program ?? null,
      plan_external_egress: step.external_egress ?? null,
      plan_consent_required: step.consent_required ?? null,
      consent_token_present: Boolean(token),
      consent_token_pattern: token ? /^consent_[a-f0-9]{32}$/i.test(token) : false,
      consent_database: approval?.blast_consent?.database ?? null,
      consent_program: approval?.blast_consent?.program ?? null,
      token_displayed: token ? document.documentElement.innerHTML.includes(token) : false
    };
  });
  assert.equal(consentGate.create_status, 200,
    "The authenticated 16S request/plan endpoint must return HTTP 200: " + JSON.stringify(consentGate));
  assert.equal(consentGate.approval_status, 200,
    "The explicit approval/consent endpoint must return HTTP 200.");
  assert.equal(consentGate.plan_intent, "identify_taxa");
  assert.equal(consentGate.plan_tool_id, "ncbi.blastn");
  assert.equal(consentGate.plan_database, "rRNA_typestrains/16S_ribosomal_RNA");
  assert.equal(consentGate.plan_program, "blastn");
  assert.equal(consentGate.plan_external_egress, true);
  assert.equal(consentGate.plan_consent_required, true);
  assert.equal(consentGate.consent_token_present, true);
  assert.equal(consentGate.consent_token_pattern, true);
  assert.equal(consentGate.consent_database, "rRNA_typestrains/16S_ribosomal_RNA");
  assert.equal(consentGate.consent_program, "blastn");
  assert.equal(consentGate.token_displayed, false,
    "The single-use consent token must never be displayed in the page.");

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
  const historyEntry = await page.locator("#blast-history-list li").innerText();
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
    ui_mode: "one-click; Run not clicked and no NCBI submission made",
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
