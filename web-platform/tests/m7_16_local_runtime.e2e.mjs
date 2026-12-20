// M7.16A LOCAL-ONLY real-browser E2E. Runs against the QA evidence shim on
// 127.0.0.1:8740 (which proxies to the local Worker on 8787). Every action
// below is a real Playwright interaction: sign-up/sign-in/sign-out, project and
// dataset writes, run creation, cross-user isolation, operator-token boundary,
// reopening the genuine M7.14.3 run and downloading one real export.
//
// No scientific job is submitted, no provider/model/host outside 127.0.0.1 is
// contacted, and no credential is printed. Unique synthetic @example.test
// addresses make the run deterministic from a fresh migrated local database.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(WEB_ROOT, "..");
const BASE = "http://127.0.0.1:8740";
const WORKER = "http://127.0.0.1:8787";
const QA_SCRIPT = join(WEB_ROOT, "scripts", "m716-qa-server.mjs");
const SHOTS = join(REPO_ROOT, "docs", "acceptance", "m716-evidence");
const SNAPSHOT = JSON.parse(readFileSync(join(REPO_ROOT, "docs", "preview", "m715-result-snapshot.json"), "utf8"));
const RUN_ID = "job_a8817e35d7534d98";
const EXPECTED_SHA = "ba92b7020d63f5679c43c79832f9c6a2c244faed2b4ef824fdec746b06c0f697";
const PASSWORD = "ResearchPassw0rd!m716";
const stamp = `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;

mkdirSync(SHOTS, { recursive: true });

async function reachable(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return response.status > 0;
  } catch { return false; }
}

// Explicit bounded wait for an observed browser event instead of a fixed sleep.
async function waitForRecord(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

let qaChild = null;
if (!await reachable(`${BASE}/api/auth/get-session`)) {
  qaChild = spawn(process.execPath, [QA_SCRIPT, "8740"], { cwd: WEB_ROOT, stdio: "ignore" });
  let ready = false;
  for (let attempt = 0; attempt < 30 && !ready; attempt += 1) {
    await new Promise((done) => setTimeout(done, 200));
    ready = await reachable(`${BASE}/api/auth/get-session`);
  }
  if (!ready) throw new Error("M7.16A QA shim did not start on 127.0.0.1:8740");
}
if (!await reachable(`${WORKER}/api/auth/get-session`)) {
  throw new Error("Local Worker is not running on 127.0.0.1:8787. Start it with: wrangler dev --local --config wrangler.local.toml --persist-to <isolated-dir> --port 8787");
}

function observe(page, label) {
  const record = { label, consoleErrors: [], pageErrors: [], failed: [], badHosts: [], redirects: [], benignRedirects: [], benignAborts: [], http4xx: [] };
  page.on("console", (message) => {
    if (message.type() === "error") record.consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => record.pageErrors.push(error.message));
  page.on("requestfailed", (request) => {
    // A reload intentionally aborts any in-flight request; that is not a
    // genuine network failure of the application under test.
    const reason = request.failure()?.errorText ?? "";
    if (reason === "net::ERR_ABORTED") {
      record.benignAborts.push(`${request.method()} ${request.url()}`);
      return;
    }
    record.failed.push(`${request.method()} ${request.url()} (${reason})`);
  });
  page.on("request", (request) => {
    let host;
    try { host = new URL(request.url()).hostname; } catch { return; }
    if (!["127.0.0.1", "localhost"].includes(host)) record.badHosts.push(`${host} ${request.url()}`);
  });
  page.on("response", (response) => {
    const status = response.status();
    if (status >= 400) {
      record.http4xx.push(`${status} ${response.url()}`);
      return;
    }
    if (status < 300) return;
    // 304 is a cache revalidation; 307/308 to a same-origin extensionless path
    // is the Workers asset layer's normal clean-URL normalization. Neither is
    // an unexpected navigation redirect.
    if (status === 304) return;
    const location = response.headers()["location"] ?? "";
    if ([307, 308].includes(status) && location.startsWith("/")) {
      record.benignRedirects.push(`${status} ${response.url()} -> ${location}`);
      return;
    }
    record.redirects.push(`${status} ${response.url()}`);
  });
  return record;
}

function assertClean(record) {
  assert.deepEqual(record.consoleErrors, [], `${record.label}: console errors; 4xx: ${record.http4xx.join(", ")}`);
  assert.deepEqual(record.pageErrors, [], `${record.label}: page errors`);
  assert.deepEqual(record.failed, [], `${record.label}: failed requests`);
  assert.deepEqual(record.badHosts, [], `${record.label}: external host requests escaped`);
  assert.deepEqual(record.redirects, [], `${record.label}: unexpected redirects; 4xx: ${record.http4xx.join(", ")}`);
}

async function assertNoOverflow(page, label) {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    const overflow = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `${label}: horizontal overflow ${overflow}px at ${viewport.width}px`);
    await page.screenshot({ path: join(SHOTS, `${label}-${viewport.width}.png`), fullPage: true });
  }
}

const browser = await chromium.launch({ headless: true });
const records = [];
const performed = [];
try {
  // ------------------------------------------------- A. researcher A signs up
  const contextA = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const pageA = await contextA.newPage();
  const recA = observe(pageA, "workspace");
  records.push(recA);
  const emailA = `m716a-${stamp}@example.test`;
  await pageA.goto(`${BASE}/workspace.html`);
  await pageA.waitForSelector("#ws-session-identity");
  assert.match(await pageA.locator("#ws-mode-banner").innerText(), /Three access modes/);
  assert.match(await pageA.locator("#ws-session-identity").innerText(), /Not signed in/);
  assert.match(await pageA.locator("#ws-mode-label").innerText(), /local browser session/);

  await pageA.fill("#ws-auth-email", emailA);
  await pageA.fill("#ws-auth-name", "Researcher A");
  await pageA.fill("#ws-auth-password", PASSWORD);
  await pageA.click("#ws-auth-signup");
  await pageA.waitForFunction((email) =>
    document.getElementById("ws-session-identity").textContent.includes(email), emailA);
  assert.match(await pageA.locator("#ws-mode-label").innerText(), /server-verified researcher session/);
  assert.equal(await pageA.locator("#ws-auth-signout").isVisible(), true);
  performed.push("sign up researcher A via the workspace UI");

  await pageA.reload();
  await pageA.waitForFunction((email) =>
    document.getElementById("ws-session-identity").textContent.includes(email), emailA);
  assert.match(await pageA.locator("#ws-mode-label").innerText(), /server-verified researcher session/);
  performed.push("reload and confirm the server-verified session persists");

  // --------------------------------------------- B. sign out, then sign in again
  await pageA.click("#ws-auth-signout");
  await pageA.waitForFunction(() =>
    document.getElementById("ws-session-identity").textContent.includes("Not signed in"));
  assert.match(await pageA.locator("#ws-mode-label").innerText(), /local browser session/);
  await pageA.fill("#ws-auth-email", emailA);
  await pageA.fill("#ws-auth-password", PASSWORD);
  await pageA.click("#ws-auth-signin");
  await pageA.waitForFunction((email) =>
    document.getElementById("ws-session-identity").textContent.includes(email), emailA);
  await pageA.reload();
  await pageA.waitForFunction((email) =>
    document.getElementById("ws-session-identity").textContent.includes(email), emailA);
  performed.push("sign out, sign in again and confirm persistence");

  // ------------------------- C. real owner-scoped project / dataset / planned run
  const projectName = `M7.16A project ${stamp}`;
  await pageA.fill("#ws-project-name", projectName);
  await pageA.fill("#ws-project-description", "Owner-scoped API check; metadata only");
  await pageA.fill("#ws-project-objective", "Verify cookie-based server ownership");
  await pageA.click("#ws-project-create");
  await pageA.waitForSelector("#ws-project-list button");
  const projectButton = pageA.locator("#ws-project-list button", { hasText: projectName });
  await projectButton.click();
  await pageA.waitForSelector("#ws-detail:not([hidden])");
  const projectId = await projectButton.getAttribute("data-project");
  assert.match(projectId, /^proj_/, "project must have a server-issued public id");

  const datasetName = `m716-panel-${stamp}.fasta`;
  const digest = createHash("sha256").update(`m716-dataset-${stamp}`).digest("hex");
  await pageA.fill("#ws-dataset-filename", datasetName);
  await pageA.fill("#ws-dataset-size", "1234");
  await pageA.fill("#ws-dataset-sha256", digest);
  await pageA.fill("#ws-dataset-format", "fasta");
  await pageA.click("#ws-dataset-register");
  await pageA.waitForFunction((name) =>
    document.getElementById("ws-datasets").textContent.includes(name), datasetName);

  await pageA.locator('#ws-catalog button[data-workflow="16s-rrna-identification"]').click();
  // The server records a draft run for the "create planned run" action; it is
  // never submitted or executed by this workspace.
  await pageA.waitForFunction(() =>
    document.getElementById("ws-runs").textContent.includes("draft"));

  // Clear local browser metadata; everything must still come from the server.
  await pageA.evaluate(() => { try { localStorage.removeItem("m74_workspace_local_v1"); } catch { /* ignored */ } });
  await pageA.reload();
  await pageA.waitForFunction((email) =>
    document.getElementById("ws-session-identity").textContent.includes(email), emailA);
  await pageA.locator("#ws-project-list button", { hasText: projectName }).click();
  await pageA.waitForSelector("#ws-detail:not([hidden])");
  assert.match(await pageA.locator("#ws-datasets").innerText(), new RegExp(datasetName));
  assert.match(await pageA.locator("#ws-runs").innerText(), /draft/);
  const ownerRead = await pageA.evaluate(async (id) => {
    const response = await fetch(`/api/workspace/projects/${encodeURIComponent(id)}`, { credentials: "same-origin" });
    return { status: response.status, body: await response.json() };
  }, projectId);
  assert.equal(ownerRead.status, 200);
  assert.equal(ownerRead.body.project.id, projectId);
  performed.push("created project/dataset/planned run, cleared localStorage, reopened from server APIs");
  await assertNoOverflow(pageA, "workspace-session");
  assertClean(recA);

  // ----------------------------------------- D. researcher B cannot open A's data
  const contextB = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pageB = await contextB.newPage();
  const recB = observe(pageB, "workspace-mobile");
  records.push(recB);
  const emailB = `m716b-${stamp}@example.test`;
  await pageB.goto(`${BASE}/workspace.html`);
  await pageB.fill("#ws-auth-email", emailB);
  await pageB.fill("#ws-auth-name", "Researcher B");
  await pageB.fill("#ws-auth-password", PASSWORD);
  await pageB.click("#ws-auth-signup");
  await pageB.waitForFunction((email) =>
    document.getElementById("ws-session-identity").textContent.includes(email), emailB);
  const crossUser = await pageB.evaluate(async (id) => {
    const response = await fetch(`/api/workspace/projects/${encodeURIComponent(id)}`, { credentials: "same-origin" });
    return { status: response.status, body: await response.json() };
  }, projectId);
  assert.ok([403, 404].includes(crossUser.status), `B must not read A's project, got ${crossUser.status}`);
  assert.equal(crossUser.body.project, undefined);
  // The deliberately rejected cross-user read is the ONLY 4xx/browser error on
  // this page. Account for it explicitly rather than relaxing the global check.
  await waitForRecord(() => recB.consoleErrors.some((message) =>
    message.includes(`${crossUser.status} (Not Found)`) || message.includes(`${crossUser.status} (Forbidden)`)),
  "the denied cross-user browser notice");
  assert.deepEqual(recB.http4xx, [`${crossUser.status} ${BASE}/api/workspace/projects/${projectId}`]);
  const expectedDeniedIndex = recB.consoleErrors.findIndex((message) =>
    message.includes(`${crossUser.status} (Not Found)`) || message.includes(`${crossUser.status} (Forbidden)`));
  assert.ok(expectedDeniedIndex >= 0, "the denied read should surface one browser resource notice");
  recB.consoleErrors.splice(expectedDeniedIndex, 1);
  performed.push(`researcher B's in-page API read of A's project returned ${crossUser.status}`);
  await assertNoOverflow(pageB, "workspace-mobile");
  assertClean(recB);
  await contextB.close();

  // -------------------------- E. operator token boundary + human precedence
  const devVars = readFileSync(join(WEB_ROOT, ".dev.vars"), "utf8");
  const operatorToken = devVars.match(/^AI_AGENT_TOKEN=(.*)$/m)?.[1]?.trim();
  assert.ok(operatorToken, "local operator token must be present in gitignored .dev.vars");
  const contextOp = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pageOp = await contextOp.newPage();
  const recOp = observe(pageOp, "operator");
  records.push(recOp);
  await pageOp.goto(`${BASE}/workspace.html`);
  await pageOp.locator("#ws-operator").evaluate((el) => { el.open = true; });
  await pageOp.fill("#ws-agent-token", operatorToken);
  await pageOp.click("#ws-operator-enable");
  await pageOp.waitForFunction(() =>
    document.getElementById("ws-mode-label").textContent.includes("operator API"));
  const operatorRoutes = await pageOp.evaluate(async (token) => {
    const workflows = await fetch("/api/workspace/workflows", {
      headers: { "X-Agent-Token": token }
    });
    const consent = await fetch("/api/providers/consent", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": token },
      body: JSON.stringify({ provider: "galaxy", granted: true, dataset_id: "ds_0000000000000000" })
    });
    return { workflows: workflows.status, consent: consent.status, consentBody: await consent.json() };
  }, operatorToken);
  assert.equal(operatorRoutes.workflows, 200, "operator token must reach operator routes");
  assert.ok([401, 503].includes(operatorRoutes.consent),
    `operator token must never satisfy a human-only endpoint, got ${operatorRoutes.consent}`);
  assert.notEqual(operatorRoutes.consentBody.success, true);
  // The intentionally unauthorized consent request is the only expected 4xx on
  // this page; account for its browser resource notice explicitly.
  await waitForRecord(() => recOp.consoleErrors.some((message) =>
    message.includes(`${operatorRoutes.consent} (Unauthorized)`) || message.includes(`${operatorRoutes.consent} (Service Unavailable)`)),
  "the denied consent browser notice");
  assert.deepEqual(recOp.http4xx, [`${operatorRoutes.consent} ${BASE}/api/providers/consent`]);
  const expectedDeniedOpIndex = recOp.consoleErrors.findIndex((message) =>
    message.includes(`${operatorRoutes.consent} (Unauthorized)`) || message.includes(`${operatorRoutes.consent} (Service Unavailable)`));
  assert.ok(expectedDeniedOpIndex >= 0, "the denied consent should surface one browser resource notice");
  recOp.consoleErrors.splice(expectedDeniedOpIndex, 1);
  performed.push(`operator token reached operator routes (200) but human-only consent returned ${operatorRoutes.consent}`);

  // A verified human session overrides the already-entered operator token.
  await pageOp.fill("#ws-auth-email", emailA);
  await pageOp.fill("#ws-auth-password", PASSWORD);
  await pageOp.click("#ws-auth-signin");
  await pageOp.waitForFunction((email) =>
    document.getElementById("ws-session-identity").textContent.includes(email), emailA);
  assert.match(await pageOp.locator("#ws-mode-label").innerText(), /server-verified researcher session/);
  assert.equal(await pageOp.locator("#ws-operator-enable").isDisabled(), true);
  performed.push("human session took precedence over the operator token");

  // P1: the operator "return" control must never fake a local session while
  // the cookie is valid. In session mode it performs a REAL server sign-out.
  const operatorReturn = pageOp.locator("#ws-operator-disable");
  assert.match(await operatorReturn.textContent(), /Sign out and return to local session/);
  await pageOp.locator("#ws-operator").evaluate((el) => { el.open = true; });
  await operatorReturn.click();
  await pageOp.waitForFunction(() =>
    document.getElementById("ws-session-identity").textContent.includes("Not signed in"));
  assert.match(await pageOp.locator("#ws-mode-label").innerText(), /local browser session/);
  assert.match(await pageOp.locator("#ws-status").innerText(), /Signed out through the access panel/);
  assert.equal(await pageOp.locator("#ws-auth-signout").isVisible(), false);
  const sessionAfterReturn = await pageOp.evaluate(async () => {
    const response = await fetch("/api/auth/get-session", { credentials: "same-origin" });
    return { status: response.status, body: await response.json() };
  });
  assert.equal(sessionAfterReturn.status, 200);
  assert.equal(sessionAfterReturn.body, null, "the cookie must really be cleared by the server");
  await pageOp.reload();
  await pageOp.waitForFunction(() =>
    document.getElementById("ws-session-identity").textContent.includes("Not signed in"));
  performed.push("clicked 'Sign out and return to local session' in operator panel: real sign-out, no false local label");
  assertClean(recOp);
  await contextOp.close();

  // ------------------------ F. genuine M7.14.3 result, no invented values
  const recMicro = observe(pageA, "microbiome");
  records.push(recMicro);
  await pageA.goto(`${BASE}/microbiome.html?run_id=${RUN_ID}`);
  await pageA.waitForSelector("#mb-results:not([hidden])");
  assert.match(await pageA.locator("#mb-asv").innerText(),
    new RegExp(`${SNAPSHOT.asv.feature_count} ASV\\(s\\) across ${SNAPSHOT.asv.sample_count} sample\\(s\\)`));
  assert.match(await pageA.locator("#mb-asv").innerText(),
    new RegExp(`${SNAPSHOT.asv.total_assignable_reads} assignable reads`));
  assert.match(await pageA.locator("#mb-composition").innerText(), /Bacteroidota/);
  assert.match(await pageA.locator("#mb-alpha").innerText(), /Faith's PD/);
  assert.match(await pageA.locator("#mb-alpha").innerText(),
    new RegExp(String(SNAPSHOT.alpha.samples[0].observed_features)));
  assert.match(await pageA.locator("#mb-alpha").innerText(),
    /Faith's PD is not computed by the worker: it requires a valid rooted tree\./);
  assert.match(await pageA.locator("#mb-beta").innerText(), new RegExp(SNAPSHOT.beta.samples[0]));
  assert.equal(await pageA.locator("#mb-pcoa svg").count(), 1);
  assert.equal(await pageA.locator("#mb-pcoa svg circle").count(), SNAPSHOT.pcoa.coordinates.length);
  assert.match(await pageA.locator("#mb-ordination-note").innerText(),
    new RegExp(SNAPSHOT.ordination.note.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(0, 24)));
  assert.match(await pageA.locator("#mb-integrity").innerText(), /No statistical significance/);
  const combined = await pageA.locator("#mb-results").innerText();
  assert.equal(combined.includes("999999"), false, "no invented sentinel values");
  assert.equal(SNAPSHOT.beta.metric, "bray_curtis");
  performed.push("reopened genuine run: 702 ASVs / 34 samples / 134820 reads, taxonomy, alpha, Bray-Curtis, real PCoA");

  // One real download: byte count and SHA-256 must match the stored record.
  const [download] = await Promise.all([
    pageA.waitForEvent("download"),
    pageA.locator("#mb-downloads button", { hasText: "feature-table.tsv" }).first().click()
  ]);
  const downloadPath = join(tmpdir(), `m716-feature-table-${stamp}.tsv`);
  await download.saveAs(downloadPath);
  const bytes = readFileSync(downloadPath);
  assert.equal(bytes.length, 72865);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), EXPECTED_SHA);
  unlinkSync(downloadPath);
  performed.push("downloaded feature-table.tsv: 72865 bytes, matching SHA-256");
  await assertNoOverflow(pageA, "microbiome-desktop");
  assertClean(recMicro);

  // ------------------- G. truthful unavailable/partial states on other pages
  const pageChecks = [
    { file: "research-assistant.html", label: "assistant",
      selectors: [["#ra-timeline-note", /What would you like to explore\?/]],
      disabled: ["#ra-send-model"] },
    { file: "16s.html", label: "16s",
      selectors: [["#submit-note", /One submission per 10 seconds/]],
      disabled: ["#create-request", "#approve-plan", "#submit-blast"] },
    { file: "phylo.html", label: "phylo",
      selectors: [["#phylo-fasta-stats", /No sequences loaded yet/]],
      disabled: ["#phylo-plan", "#phylo-run"] },
    { file: "protein.html", label: "protein",
      selectors: [["#protein-validation", /FASTA\/sequence input is empty/]],
      disabled: ["#protein-plan", "#protein-annotate"] }
  ];
  for (const check of pageChecks) {
    const page = await contextA.newPage();
    const record = observe(page, check.label);
    records.push(record);
    await page.goto(`${BASE}/${check.file}`);
    for (const [selector, pattern] of check.selectors) {
      await page.waitForSelector(selector);
      assert.match(await page.locator(selector).innerText(), pattern, `${check.label}: ${selector}`);
    }
    for (const selector of check.disabled) {
      assert.equal(await page.locator(selector).isDisabled(), true, `${check.label}: ${selector} must stay disabled`);
    }
    await assertNoOverflow(page, check.label);
    assertClean(record);
    await page.close();
  }
  performed.push("assistant/16S/phylo/protein pages showed honest unavailable or partial states");

  console.log("M7.16A LOCAL RUNTIME E2E: PASS");
  for (const action of performed) console.log(`  - ${action}`);
  console.log(`  - screenshots written to ${SHOTS}`);
  console.log(`  - ${records.length} page observation sets: no console errors, page errors, failed requests, redirects or external hosts`);
} finally {
  await browser.close();
  if (qaChild) qaChild.kill();
}
