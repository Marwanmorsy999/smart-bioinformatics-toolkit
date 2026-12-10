import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\\/+$/, "");
const APPROVED = "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev";
if (BASE !== APPROVED) throw new Error("Refusing to run against anything except the approved staging Worker.");

const email = "sba-workbench-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const projectName = "Staging Workbench Autopilot " + randomBytes(4).toString("hex");
const fasta = ">autopilot_test_record\nACGTACGTACGTACGTACGTACGTACGTACGT\n";
const fileBytes = Buffer.from(fasta, "utf8");
const expectedSha = createHash("sha256").update(fileBytes).digest("hex");

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const datasetPosts = [];
const prohibitedSubmissions = [];
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(error.message));
page.on("request", (request) => {
  if (request.method() !== "POST") return;
  let pathname = "";
  try { pathname = new URL(request.url()).pathname; } catch { return; }
  if (pathname.startsWith("/api/workspace/projects/") && pathname.endsWith("/datasets")) {
    try { datasetPosts.push(request.postDataJSON()); } catch { datasetPosts.push(null); }
  }
  if (
    pathname === "/api/providers/jobs"
    || pathname === "/api/providers/galaxy/upload"
    || (pathname.startsWith("/api/ai/workflows/")
      && ["/run", "/resume", "/continue-stages", "/resume-stages"].some((suffix) => pathname.endsWith(suffix)))
  ) prohibitedSubmissions.push(pathname);
});

try {
  // Create one real, temporary server-verified researcher session in staging.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging Workbench Autopilot QA");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  await page.waitForFunction(() => /Signed in as .*server-verified/.test(
    document.getElementById("wb-session-identity")?.textContent || ""
  ), null, { timeout: 30000 });

  const identity = await page.evaluate(async () => {
    const [sessionResponse, identityResponse] = await Promise.all([
      fetch("/api/auth/get-session", { credentials: "same-origin" }),
      fetch("/api/assistant/identity", { credentials: "same-origin" })
    ]);
    const session = await sessionResponse.json();
    const user = await identityResponse.json();
    return {
      session_http: sessionResponse.status,
      session_verified: typeof session?.user?.id === "string",
      identity_http: identityResponse.status,
      authenticated: user?.authenticated === true
    };
  });
  assert.equal(identity.session_http, 200);
  assert.equal(identity.session_verified, true);
  assert.equal(identity.identity_http, 200);
  assert.equal(identity.authenticated, true);

  // Create one owned project. The page must open it rather than asking the
  // researcher to select the only available active project again.
  await page.click("#wb-new-project");
  await page.fill("#wb-project-name", projectName);
  await page.fill("#wb-project-objective", "Assess a tiny nucleotide input and recommend the next suitable analysis.");
  await page.click("#wb-project-create");
  await page.waitForFunction((name) => {
    const project = document.getElementById("wb-project");
    return project && !project.hidden && document.getElementById("wb-view-name")?.textContent === name;
  }, projectName, { timeout: 30000 });

  // Reload without a project query parameter. With exactly one active project,
  // the server-owned roster should restore it automatically.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.waitForFunction((name) => {
    const project = document.getElementById("wb-project");
    return project && !project.hidden && document.getElementById("wb-view-name")?.textContent === name;
  }, projectName, { timeout: 30000 });
  assert.equal(new URL(page.url()).searchParams.has("project"), false,
    "Auto-selection must work without a manually supplied project id.");

  // Select a tiny file. SHA-256, size, filename and format must be calculated
  // in-browser only. No dataset registration or provider upload occurs here.
  await page.click('.wb-tab[data-view="datasets"]');
  await page.locator("#wb-ds-file").setInputFiles({
    name: "autopilot_test.fasta",
    mimeType: "text/plain",
    buffer: fileBytes
  });
  await page.waitForFunction((sha) => document.getElementById("wb-ds-sha256")?.value === sha,
    expectedSha, { timeout: 15000 });
  assert.equal(await page.locator("#wb-ds-filename").inputValue(), "autopilot_test.fasta");
  assert.equal(await page.locator("#wb-ds-size").inputValue(), String(fileBytes.length));
  assert.equal(await page.locator("#wb-ds-format").inputValue(), "fasta");
  assert.equal(await page.locator("#wb-ds-validation").inputValue(), "unvalidated");
  assert.equal(datasetPosts.length, 0, "Selecting a file must not register metadata automatically.");
  assert.deepEqual(prohibitedSubmissions, [], "Selecting a file must not upload bytes or launch a job.");

  // Registration remains a distinct, deliberate metadata-only submit. Its
  // body may include hashes/labels but must never contain FASTA content.
  const registerResponsePromise = page.waitForResponse((response) => {
    try {
      const pathname = new URL(response.url()).pathname;
      return pathname.startsWith("/api/workspace/projects/")
        && pathname.endsWith("/datasets")
        && response.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 30000 });
  await page.click("#wb-ds-register");
  const registrationResponse = await registerResponsePromise;
  assert.ok([200, 201].includes(registrationResponse.status()),
    "Metadata registration must be accepted by the authenticated owner endpoint.");
  await page.waitForFunction(() => document.querySelectorAll("#wb-datasets-body tr").length > 0, null, { timeout: 30000 });
  assert.equal(datasetPosts.length, 1);
  assert.equal(datasetPosts[0]?.filename, "autopilot_test.fasta");
  assert.equal(datasetPosts[0]?.size_bytes, fileBytes.length);
  assert.equal(datasetPosts[0]?.sha256, expectedSha);
  assert.equal(datasetPosts[0]?.file_format, "fasta");
  assert.equal(JSON.stringify(datasetPosts[0]).includes(fasta), false,
    "Dataset registration must not send file contents, only metadata.");
  assert.deepEqual(prohibitedSubmissions, [], "Metadata registration must not launch scientific jobs.");

  // The same project context should enable the one-click plan recommendation.
  // It calls the existing structured orchestration endpoint and must remain
  // an unsubmitted proposal; the prompt explicitly acknowledges metadata-only.
  await page.waitForFunction(() => {
    const button = document.getElementById("wb-orch-auto");
    return button && !button.disabled;
  }, null, { timeout: 30000 });
  const planRequestPromise = page.waitForRequest((request) => {
    try {
      return new URL(request.url()).pathname === "/api/assistant/orchestration/reason"
        && request.method() === "POST";
    } catch { return false; }
  }, { timeout: 60000 });
  const planResponsePromise = page.waitForResponse((response) => {
    try {
      return new URL(response.url()).pathname === "/api/assistant/orchestration/reason"
        && response.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 60000 });
  await page.click("#wb-orch-auto");
  const [planRequest, planResponse] = await Promise.all([planRequestPromise, planResponsePromise]);
  const planPayload = planRequest.postDataJSON();
  assert.equal(planResponse.status(), 200, "Structured auto-planning must return a real server response.");
  const planBody = await planResponse.json();
  assert.equal(planPayload?.project?.startsWith?.("proj_") ?? false, true,
    "The auto-plan request must be bound to the current project.");
  assert.match(planPayload?.question ?? "", /metadata-only/i);
  assert.equal((planPayload?.question ?? "").includes(fasta), false);
  assert.ok(planBody && typeof planBody === "object");
  assert.ok(planBody.app_state && typeof planBody.app_state === "object",
    "The response must include the server's verified project/catalog state.");
  assert.deepEqual(prohibitedSubmissions, [], "Auto-planning must not approve, upload or execute a scientific workflow.");
  assert.equal(pageErrors.length, 0, "Workbench automation must not raise browser exceptions.");

  console.log("LIVE_STAGING_WORKBENCH_AUTOPILOT " + JSON.stringify({
    auth: { session_verified: identity.session_verified, authenticated: identity.authenticated },
    project: { auto_opened_on_reload: true, project_id_in_url_required: false },
    local_file_metadata: {
      filename_filled: true, size_bytes: fileBytes.length, sha256_verified: true,
      format: "fasta", local_file_upload_requests: 0
    },
    dataset_registration: {
      http_status: registrationResponse.status(),
      metadata_records: datasetPosts.length,
      raw_file_bytes_sent: false
    },
    auto_plan: {
      http_status: planResponse.status(),
      project_bound: true,
      metadata_only_prompt: true,
      app_state_present: true,
      submitted_or_executed: false
    },
    prohibited_scientific_submissions: prohibitedSubmissions.length,
    browser_exceptions: pageErrors.length
  }));
} finally {
  await context.close();
  await browser.close();
}
