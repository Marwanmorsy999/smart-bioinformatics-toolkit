// STAGING-ONLY genuine researcher journey validation.
// Real Chromium via Playwright, real UI interactions, NO assistant/model inference request.
// Evidence output: this folder (screenshots/, journey.json, REPORT.md, feature-table download).
import { chromium } from "playwright";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev";
const OUT = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(OUT, "screenshots");
fs.mkdirSync(SHOTS, { recursive: true });

const STAMP = "20261202T162256Z-" + randomBytes(3).toString("hex");
const EMAIL = `researcher-qa-${STAMP.toLowerCase()}@example.test`;
const PASSWORD = `Qa-Research-${STAMP}-Strong!7`;
const NAME = "QA Researcher";
const RUN_ID = "job_a8817e35d7534d98";
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const PROJECT_NAME = `QA researcher journey ${STAMP}`;

const steps = [];
const screenshots = [];
const consoleErrors = [];
const pageErrors = [];
const httpErrors = [];
const forbiddenRequests = [];
const apiEvidence = {};
let projectId = null;
let fatal = null;
let downloadInfo = null;
let registrationPath = "not attempted";

function record(name, pass, detail = "", httpStatus = null) {
  const step = { name, pass: Boolean(pass), detail: String(detail ?? "").slice(0, 2000), http_status: httpStatus };
  steps.push(step);
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${httpStatus === null ? "" : ` [HTTP ${httpStatus}]`} :: ${step.detail}`);
  return Boolean(pass);
}

async function apiFetch(page, method, urlPath, payload) {
  return page.evaluate(async ({ method, urlPath, payload }) => {
    const init = { method, credentials: "same-origin", headers: {} };
    if (payload !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(payload);
    }
    const response = await fetch(urlPath, init);
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    const headers = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    return { status: response.status, body, text: text.slice(0, 20000), headers };
  }, { method, urlPath, payload });
}

async function capture(label, page, note, fullPage = true) {
  const file = path.join(SHOTS, `${label}.png`);
  await page.screenshot({ path: file, fullPage });
  const stat = fs.statSync(file);
  screenshots.push({ label, note, path: path.relative(OUT, file).replace(/\\/g, "/"), bytes: stat.size, viewport: page.viewportSize() });
  return file;
}

async function openAccess(page) {
  await page.locator("#wb-access").evaluate((el) => { el.open = true; });
}

async function waitIdentity(page, email, timeout = 30000) {
  await page.waitForFunction((value) => {
    const el = document.getElementById("wb-session-identity");
    return el && el.textContent.includes(value);
  }, email, { timeout });
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: DESKTOP, acceptDownloads: true, deviceScaleFactor: 1 });
const page = await context.newPage();
page.setDefaultTimeout(30000);

page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 300)); });
page.on("pageerror", (err) => pageErrors.push(err.message.slice(0, 300)));
page.on("response", (res) => { if (res.status() >= 400) httpErrors.push(`${res.status()} ${new URL(res.url()).pathname}`); });
page.on("request", (req) => {
  const u = req.url();
  if (/\/api\/assistant\/chat|\/api\/assistant\/orchestration\/reason|chat\.completions|chat\/completions/i.test(u)) {
    forbiddenRequests.push(`${req.method()} ${new URL(u).pathname}`);
  }
});

try {
  // ---------------------------------------------------------------- 1. homepage
  await page.setViewportSize(DESKTOP);
  const homeResp = await page.goto(`${BASE}/`, { waitUntil: "load", timeout: 45000 });
  const homeTitle = await page.title();
  const navDesktop = await page.locator("#primary-nav a").allTextContents();
  const expectedNav = ["Tools", "Research workspace", "Research workbench", "Phylogenetics", "Protein annotation", "16S", "Microbiome", "Assistant", "Research history", "About"];
  const navOkDesktop = expectedNav.every((label) => navDesktop.some((text) => text.trim() === label));
  record("01.homepage.desktop", homeResp.status() === 200 && homeTitle === "Smart Bioinformatics AI" && navOkDesktop,
    `title=${JSON.stringify(homeTitle)} navLinks=${navDesktop.length} navComplete=${navOkDesktop}`, homeResp.status());
  await capture("01-home-desktop", page, "Homepage title and main navigation at 1440x900");

  await page.setViewportSize(MOBILE);
  await page.goto(`${BASE}/`, { waitUntil: "load", timeout: 45000 });
  const homeTitleMobile = await page.title();
  const toggleVisible = await page.locator(".nav-toggle").isVisible();
  await page.locator(".nav-toggle").click();
  const navMobile = await page.locator("#primary-nav a").allTextContents();
  const navOkMobile = expectedNav.every((label) => navMobile.some((text) => text.trim() === label));
  record("01.homepage.mobile", homeTitleMobile === "Smart Bioinformatics AI" && navOkMobile && toggleVisible,
    `title=${JSON.stringify(homeTitleMobile)} navToggle=${toggleVisible} navLinks=${navMobile.length} navComplete=${navOkMobile}`);
  await capture("01-home-mobile", page, "Homepage with opened navigation at 390x844");

  // ---------------------------------------------------------------- 2. register via UI
  await page.setViewportSize(DESKTOP);
  await page.goto(`${BASE}/workbench.html`, { waitUntil: "load", timeout: 45000 });
  await openAccess(page);
  await page.waitForSelector("#wb-session-identity");
  const initialIdentity = await page.locator("#wb-session-identity").innerText();
  await page.fill("#wb-auth-email", EMAIL);
  await page.fill("#wb-auth-name", NAME);
  await page.fill("#wb-auth-password", PASSWORD);
  let signupStatus = null;
  try {
    const signupPromise = page.waitForResponse((r) => r.url().includes("/api/auth/sign-up/email"), { timeout: 30000 });
    await page.click("#wb-auth-signup");
    signupStatus = (await signupPromise).status();
    await waitIdentity(page, EMAIL);
    registrationPath = "UI sign-up via #wb-auth-signup (workbench.html)";
  } catch (error) {
    registrationPath = `UI sign-up attempted and FAILED: ${error.message.slice(0, 200)}`;
  }
  const identityAfterSignup = await page.locator("#wb-session-identity").innerText().catch(() => "unavailable");
  const modeAfterSignup = await page.locator("#wb-mode-label").innerText().catch(() => "unavailable");
  const sessionAfterSignup = await apiFetch(page, "GET", "/api/auth/get-session");
  apiEvidence.signup_session = { status: sessionAfterSignup.status, email_verified: sessionAfterSignup.body?.user?.email === EMAIL };
  record("02.registration.via_ui", [200, 201].includes(signupStatus) && identityAfterSignup.includes(EMAIL)
      && sessionAfterSignup.status === 200 && sessionAfterSignup.body?.user?.email === EMAIL
      && /server-verified researcher session/.test(modeAfterSignup),
    `path=${registrationPath} initial=${JSON.stringify(initialIdentity.slice(0, 80))} identity=${JSON.stringify(identityAfterSignup.slice(0, 140))} mode=${JSON.stringify(modeAfterSignup.slice(0, 140))} sessionEmail=${sessionAfterSignup.body?.user?.email ?? "none"}`,
    signupStatus);
  await capture("02-registered-workbench-desktop", page, "Authenticated workbench after UI sign-up (desktop)");
  await page.setViewportSize(MOBILE);
  await page.goto(`${BASE}/workbench.html`, { waitUntil: "load", timeout: 45000 });
  await openAccess(page);
  await waitIdentity(page, EMAIL);
  await capture("02-registered-workbench-mobile", page, "Authenticated workbench after UI sign-up (mobile)");
  await page.setViewportSize(DESKTOP);

  // ---------------------------------------------------------------- 3. logout / login
  await page.goto(`${BASE}/workbench.html`, { waitUntil: "load", timeout: 45000 });
  await openAccess(page);
  await waitIdentity(page, EMAIL);
  let signoutStatus = null;
  try {
    const p = page.waitForResponse((r) => r.url().includes("/api/auth/sign-out"), { timeout: 20000 });
    await page.click("#wb-auth-signout");
    signoutStatus = (await p).status();
    await page.waitForFunction(() => document.getElementById("wb-session-identity").textContent.includes("Not signed in"), null, { timeout: 20000 });
  } catch (error) {
    record("03.logout.interaction", false, `sign-out interaction failed: ${error.message.slice(0, 200)}`, signoutStatus);
  }
  const afterLogout = await apiFetch(page, "GET", "/api/auth/get-session");
  const logoutConfirmed = afterLogout.status !== 200 || !afterLogout.body?.user?.email;
  record("03.logout", logoutConfirmed && [200, 201].includes(signoutStatus),
    `identity=${JSON.stringify((await page.locator("#wb-session-identity").innerText()).slice(0, 100))} getSession=${afterLogout.status} userEmail=${afterLogout.body?.user?.email ?? "none"}`, signoutStatus);

  await page.fill("#wb-auth-email", EMAIL);
  await page.fill("#wb-auth-password", PASSWORD);
  let signinStatus = null;
  try {
    const p = page.waitForResponse((r) => r.url().includes("/api/auth/sign-in/email"), { timeout: 20000 });
    await page.click("#wb-auth-signin");
    signinStatus = (await p).status();
    await waitIdentity(page, EMAIL);
  } catch (error) {
    record("03.login_again", false, `sign-in interaction failed: ${error.message.slice(0, 200)}`, signinStatus);
  }
  const sessionAfterLogin = await apiFetch(page, "GET", "/api/auth/get-session");
  const identityAfterLogin = await page.locator("#wb-session-identity").innerText().catch(() => "unavailable");
  record("03.login_again", [200, 201].includes(signinStatus) && identityAfterLogin.includes(EMAIL)
      && sessionAfterLogin.status === 200 && sessionAfterLogin.body?.user?.email === EMAIL,
    `identity=${JSON.stringify(identityAfterLogin.slice(0, 140))} sessionEmail=${sessionAfterLogin.body?.user?.email ?? "none"}`,
    signinStatus);
  await capture("03-session-persisted-desktop", page, "Signed back in through the UI after logout");

  // ---------------------------------------------------------------- 4. project via UI
  await page.goto(`${BASE}/workbench.html`, { waitUntil: "load", timeout: 45000 });
  await openAccess(page);
  await waitIdentity(page, EMAIL);
  await page.click("#wb-new-project");
  await page.fill("#wb-project-name", PROJECT_NAME);
  await page.fill("#wb-project-objective", "Validate the genuine stored Moving Pictures result in a browser journey");
  await page.fill("#wb-project-description", "STAGING-ONLY QA journey; metadata only, no scientific result created");
  const createPromise = page.waitForResponse((r) => /\/api\/workspace\/projects/.test(r.url()) && r.request().method() === "POST", { timeout: 30000 });
  await page.click("#wb-project-create");
  let createStatus = null;
  try { createStatus = (await createPromise).status(); } catch { /* recorded below */ }
  await page.waitForSelector("#wb-project:not([hidden])", { timeout: 30000 });
  projectId = new URL(page.url()).searchParams.get("project");
  const nameShown = await page.locator("#wb-view-name").innerText().catch(() => "unavailable");
  record("04.project.create_ui", /^proj_[0-9a-f]{16}$/.test(projectId ?? "") && nameShown === PROJECT_NAME,
    `projectId=${projectId} uiName=${JSON.stringify(nameShown)} expected=${JSON.stringify(PROJECT_NAME)}`, createStatus);
  await capture("04-project-created-desktop", page, `Created project ${projectId}`);
  await page.setViewportSize(MOBILE);
  await page.goto(`${BASE}/workbench.html?project=${encodeURIComponent(projectId)}&view=overview`, { waitUntil: "load", timeout: 45000 });
  await page.waitForFunction((id) => document.getElementById("wb-view-meta")?.textContent.includes(id), projectId, { timeout: 30000 });
  await capture("04-project-created-mobile", page, `Created project ${projectId} (mobile)`);
  await page.setViewportSize(DESKTOP);

  await page.goto(`${BASE}/workbench.html?project=${encodeURIComponent(projectId)}&view=overview`, { waitUntil: "load", timeout: 45000 });
  await page.waitForFunction((id) => document.getElementById("wb-view-meta")?.textContent.includes(id), projectId, { timeout: 30000 });
  const metaAfterReload = await page.locator("#wb-view-meta").innerText();
  const ownerProject = await apiFetch(page, "GET", `/api/workspace/projects/${projectId}`);
  apiEvidence.project_after_reload = { status: ownerProject.status, id: ownerProject.body?.project?.id ?? null };
  record("04.project.persistence", metaAfterReload.includes(projectId) && ownerProject.status === 200 && ownerProject.body?.project?.id === projectId,
    `urlProject=${new URL(page.url()).searchParams.get("project")} meta=${JSON.stringify(metaAfterReload.slice(0, 180))} apiProjectId=${ownerProject.body?.project?.id ?? "none"}`, ownerProject.status);
  await capture("04-project-reloaded-desktop", page, "Project persisted after full page reload");

  // ---------------------------------------------------------------- 5. workbench project context
  await page.goto(`${BASE}/workbench.html?project=${encodeURIComponent(projectId)}&view=overview`, { waitUntil: "load", timeout: 45000 });
  await page.waitForFunction((id) => {
    const meta = document.getElementById("wb-view-meta");
    const journey = document.getElementById("wb-journey-status");
    return meta && journey && meta.textContent.includes(id) && /Journey loaded/.test(journey.textContent);
  }, projectId, { timeout: 45000 });
  await openAccess(page);
  const modeContext = await page.locator("#wb-mode-label").innerText();
  const journeyStatus = await page.locator("#wb-journey-status").innerText();
  const workflowDto = await apiFetch(page, "GET", `/api/workflow?project=${encodeURIComponent(projectId)}`);
  apiEvidence.workflow = { status: workflowDto.status, project_count: Array.isArray(workflowDto.body?.projects) ? workflowDto.body.projects.length : null };
  record("05.workbench.project_context", workflowDto.status === 200 && /server-verified researcher session/.test(modeContext)
      && /Journey loaded from the read-only server workflow summary/.test(journeyStatus)
      && (workflowDto.body?.projects ?? []).some((p) => p.id === projectId || p.public_id === projectId),
    `mode=${JSON.stringify(modeContext.slice(0, 160))} journey=${JSON.stringify(journeyStatus.slice(0, 160))} workflowProjects=${apiEvidence.workflow.project_count}`,
    workflowDto.status);
  await capture("05-workbench-context-desktop", page, "Workbench with server-verified project context");

  // ---------------------------------------------------------------- 6. genuine stored result
  const resultResp = await apiFetch(page, "GET", `/api/ai/workflows/microbiome/result?run_id=${RUN_ID}`);
  const r = resultResp.body ?? {};
  apiEvidence.result = {
    http_status: resultResp.status, run_id: r.run_id ?? null, status: r.status ?? null,
    sample_count: r.asv?.sample_count ?? null, feature_count: r.asv?.feature_count ?? null,
    total_assignable_reads: r.asv?.total_assignable_reads ?? null,
    execution_mode: r.execution_mode ?? null, input_mode: r.input?.mode ?? null,
    evidence_header: resultResp.headers["x-m7-16-evidence"] ?? null,
    integrity_valid: r.integrity?.valid ?? null
  };
  const apiOk = resultResp.status === 200 && r.run_id === RUN_ID && r.status === "succeeded"
    && r.asv?.sample_count === 34 && r.asv?.feature_count === 702 && r.asv?.total_assignable_reads === 134820;
  record("06.result.api", apiOk,
    `status=${r.status} samples=${r.asv?.sample_count} features=${r.asv?.feature_count} reads=${r.asv?.total_assignable_reads} execution=${r.execution_mode} input=${r.input?.mode} evidenceHeader=${apiEvidence.result.evidence_header}`,
    resultResp.status);

  await page.goto(`${BASE}/microbiome-studio.html?run_id=${RUN_ID}&project=${encodeURIComponent(projectId)}`, { waitUntil: "load", timeout: 45000 });
  await page.waitForFunction(() => document.getElementById("studio-status")?.textContent?.includes("Loaded genuine result"), null, { timeout: 45000 });
  const studioStatus = await page.locator("#studio-status").innerText();
  const runline = await page.locator("#ov-runline").innerText();
  const demoBadgeHidden = await page.locator("#studio-demo-badge").isHidden();
  const demoBadgeText = await page.locator("#studio-demo-badge").innerText().catch(() => "");
  const sbCount = await page.locator("#sb-count").innerText();
  const txCount = await page.locator("#tx-count").innerText();
  const provenance = await page.locator("#ov-provenance").innerText();
  const genuinelyLabeled = studioStatus.includes("Loaded genuine result") && runline.includes(RUN_ID)
    && /status succeeded/i.test(runline) && sbCount.includes("Showing 34 of 34") && txCount.includes("702 assignment");
  const honestyLabel = demoBadgeHidden ? "UI did not show the demo badge" : demoBadgeText;
  record("06.result.ui", genuinelyLabeled,
    `status=${JSON.stringify(studioStatus.slice(0, 220))} runline=${JSON.stringify(runline.slice(0, 220))} samples=${JSON.stringify(sbCount)} taxonomy=${JSON.stringify(txCount)} demoBadgeHidden=${demoBadgeHidden} honestyLabel=${JSON.stringify(honestyLabel.slice(0, 220))} provenance=${JSON.stringify(provenance.slice(0, 200))}`);
  await capture("06-genuine-result-desktop", page, "Results Studio: genuine stored Moving Pictures result, desktop");
  await page.setViewportSize(MOBILE);
  await page.goto(`${BASE}/microbiome-studio.html?run_id=${RUN_ID}&project=${encodeURIComponent(projectId)}`, { waitUntil: "load", timeout: 45000 });
  await page.waitForFunction(() => document.getElementById("studio-status")?.textContent?.includes("Loaded genuine result"), null, { timeout: 45000 });
  await capture("06-genuine-result-mobile", page, "Results Studio: genuine stored Moving Pictures result, mobile");
  await page.setViewportSize(DESKTOP);

  // ---------------------------------------------------------------- 7. studio real interactions
  await page.goto(`${BASE}/microbiome-studio.html?run_id=${RUN_ID}&project=${encodeURIComponent(projectId)}`, { waitUntil: "load", timeout: 45000 });
  await page.waitForFunction(() => document.getElementById("studio-status")?.textContent?.includes("Loaded genuine result"), null, { timeout: 45000 });

  await page.locator('.studio-toc a[href="#taxonomy"]').click();
  await page.waitForFunction(() => window.location.hash === "#taxonomy", null, { timeout: 10000 });
  const taxonomyHeaderVisible = await page.locator("#taxonomy").isVisible();
  record("07.studio.section_navigation", taxonomyHeaderVisible && page.url().includes("#taxonomy"),
    `hash=${new URL(page.url()).hash} taxonomySectionVisible=${taxonomyHeaderVisible} taxonRows=${await page.locator("#tx-table tbody tr").count()}`);
  await capture("07-studio-taxonomy-desktop", page, "Section navigation: Taxonomy explorer");

  await page.locator('.studio-toc a[href="#ordination"]').click();
  await page.waitForFunction(() => window.location.hash === "#ordination", null, { timeout: 10000 });
  const svgText = await page.locator("#bd-chart svg").evaluate((el) => el.textContent).catch(() => "");
  const pairValues = await page.locator("#bd-pair-b option").evaluateAll((els) => els.map((el) => el.value));
  const selectedA = await page.locator("#bd-pair-a").inputValue().catch(() => "");
  const selectedB = await page.locator("#bd-pair-b").inputValue().catch(() => "");
  const pairBefore = await page.locator("#bd-pair-value").innerText().catch(() => "");
  const newB = pairValues.find((v) => v && v !== selectedB && v !== selectedA) ?? null;
  let pairAfter = pairBefore;
  if (newB) {
    await page.selectOption("#bd-pair-b", newB);
    pairAfter = await page.locator("#bd-pair-value").innerText().catch(() => "");
  }
  const pointCount = await page.locator("#bd-chart svg circle.plot-point").count();
  const pairChanged = Boolean(newB) && pairAfter !== pairBefore;

  // Real chart interaction: switch axes and confirm the SVG re-renders with new labels.
  await page.selectOption("#bd-axes", "PC2:PC3");
  const svgAfterAxes = await page.locator("#bd-chart svg").evaluate((el) => el.textContent).catch(() => "");
  const axesChanged = svgAfterAxes.includes("PC2 (34.49%") && !svgAfterAxes.includes("PC1 (50.61%");

  // Real chart interaction: click a plotted point and confirm the sample inspector updates.
  const point = page.locator("#bd-chart svg circle.plot-point title").first();
  const pointTitle = (await point.textContent().catch(() => "")) ?? "";
  const clickedSampleId = pointTitle.split(" · ")[0];
  await page.locator("#bd-chart svg circle.plot-point").first().click();
  const sampleDetail = await page.locator("#sb-detail").innerText().catch(() => "");
  const sampleChanged = Boolean(clickedSampleId) && sampleDetail.includes(clickedSampleId);

  record("07.studio.visualization", svgText.includes("PC1 (50.61%") && pointCount >= 30
      && pairValues.length >= 2 && pairChanged && axesChanged && sampleChanged,
    `pc1Label=${JSON.stringify(svgText.slice(0, 90))} plotPoints=${pointCount} pairOptions=${pairValues.length} pairA=${JSON.stringify(selectedA)} pairB=${JSON.stringify(selectedB)}->${JSON.stringify(newB)} pairBefore=${JSON.stringify(pairBefore.slice(0, 100))} pairAfter=${JSON.stringify(pairAfter.slice(0, 100))} pairChanged=${pairChanged} axesChanged=${axesChanged} clickedPoint=${JSON.stringify(clickedSampleId)} detailContainsPoint=${sampleChanged}`);
  await capture("08-studio-ordination-desktop", page, "PCoA chart: axes switched to PC2 x PC3, sample point selected, pairwise distance recalculated");

  await page.locator('.studio-toc a[href="#exports"]').click();
  await page.waitForFunction(() => window.location.hash === "#exports", null, { timeout: 10000 });
  const exportItem = page.locator("#ex-list .export-item", { hasText: "feature-table.tsv" }).locator("button").first();
  const exportCount = await exportItem.count();
  if (exportCount > 0) {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 30000 }),
      exportItem.click()
    ]);
    const saved = path.join(OUT, "feature-table.tsv");
    await download.saveAs(saved);
    const bytes = fs.readFileSync(saved);
    const firstLine = bytes.toString("utf8").split("\n")[0].replace(/\r$/, "");
    downloadInfo = {
      suggested_filename: download.suggestedFilename(),
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      first_line: firstLine.slice(0, 200),
      first_line_columns: firstLine.split("\t").length,
      path: path.relative(OUT, saved).replace(/\\/g, "/")
    };
  }
  apiEvidence.export = downloadInfo;
  record("07.studio.export_download", Boolean(downloadInfo) && downloadInfo.bytes > 100 && downloadInfo.suggested_filename === "feature-table.tsv",
    downloadInfo ? `file=${downloadInfo.suggested_filename} bytes=${downloadInfo.bytes} columns=${downloadInfo.first_line_columns} header=${JSON.stringify(downloadInfo.first_line.slice(0, 90))} sha256=${downloadInfo.sha256}` : "no download event occurred");
  const exportStatus = await page.locator("#ex-status").innerText().catch(() => "");
  await capture("09-studio-export-desktop", page, `Export interaction: ${exportStatus.slice(0, 120)}`);

  // ---------------------------------------------------------------- 8. guard: no inference calls
  record("08.no_inference_requests", forbiddenRequests.length === 0,
    forbiddenRequests.length === 0 ? "zero /api/assistant/chat, /api/assistant/orchestration/reason or chat-completions requests observed" : JSON.stringify(forbiddenRequests));
  record("08.no_page_errors", pageErrors.length === 0 && consoleErrors.length === 0,
    `pageErrors=${JSON.stringify(pageErrors.slice(0, 3))} consoleErrors=${JSON.stringify(consoleErrors.slice(0, 3))}`);
} catch (error) {
  fatal = `${error?.message ?? error}\n${error?.stack ?? ""}`.slice(0, 4000);
  record("journey.fatal", false, fatal);
} finally {
  await browser.close().catch(() => {});
}

const journey = {
  generated_at: new Date().toISOString(),
  target: { base_url: BASE, environment: "staging only", browser: "Playwright chromium (headless, real Chromium binary)" },
  test_account: { email: EMAIL, name: NAME, registration_path: registrationPath, email_is_synthetic: true },
  run_id: RUN_ID,
  project_id: projectId,
  steps,
  screenshots,
  api_evidence: apiEvidence,
  http_errors_observed: httpErrors,
  forbidden_requests: forbiddenRequests,
  fatal,
  overall_pass: steps.length > 0 && steps.every((s) => s.pass)
};

fs.writeFileSync(path.join(OUT, "journey.json"), JSON.stringify(journey, null, 2));

const genuineNote = "The run is a genuine, stored, succeeded result artifact read from the server (34 samples / 702 ASVs / 134820 assignable reads). It is also the explicitly allowlisted PUBLIC demonstration dataset; the UI therefore displays a 'Demonstration dataset — explicitly allowlisted public run' badge. It is NOT a private result generated by this QA account, and no scientific result was created during this journey.";
const report = `# Researcher journey — STAGING validation (${journey.generated_at})

Target: ${BASE} (staging only). Real Chromium/Playwright, one browser context, real UI clicks and a verified download.
Fresh synthetic account: ${EMAIL}. Registration path used: ${registrationPath}.
Project created through UI: ${projectId ?? "FAILED — no project id"}. Result run: ${RUN_ID}.

## Genuine vs demo data

${genuineNote}

## Steps

| Step | Result | HTTP | Evidence |
|---|---|---|---|
${steps.map((s) => `| ${s.name} | ${s.pass ? "PASS" : "FAIL"} | ${s.http_status ?? "—"} | ${s.detail.replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 300)} |`).join("\n")}

Overall: **${journey.overall_pass ? "PASS" : "FAIL"}** (${steps.filter((s) => s.pass).length}/${steps.length} steps passed).

## Screenshots

${screenshots.map((s) => `- ${s.path} (${s.bytes} bytes, ${s.viewport.width}x${s.viewport.height}) — ${s.note}`).join("\n")}

## Download

${downloadInfo ? `- ${downloadInfo.path}: ${downloadInfo.suggested_filename}, ${downloadInfo.bytes} bytes, sha256 ${downloadInfo.sha256}, first line ${JSON.stringify(downloadInfo.first_line.slice(0, 100))}` : "- No download captured."}

## Inference guard

Forbidden assistant/chat-completion requests observed: ${forbiddenRequests.length}. No assistant inference was requested.
`;
fs.writeFileSync(path.join(OUT, "REPORT.md"), report);
console.log(`\nEVIDENCE: ${OUT}`);
console.log(`OVERALL: ${journey.overall_pass ? "PASS" : "FAIL"} (${steps.filter((s) => s.pass).length}/${steps.length})`);
process.exitCode = journey.overall_pass ? 0 : 1;
