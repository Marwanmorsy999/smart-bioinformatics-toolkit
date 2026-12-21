import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";

const BASE_URL = (process.env.STAGING_BASE_URL || "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev").replace(/\/$/, "");
const EXPECTED_HOST = "smart-bioinformatics-toolkit-staging.m-2396.workers.dev";
const OUT = resolve(process.env.STAGING_SMOKE_OUT || "test-results/staging-smoke");
const checks = [], findings = [], headers = {}, consoleErrors = [], pageErrors = [];
const failedRequests = [], failedResponses = [], nonReadRequests = [], workspaceBootstrapRequests = [];

function check(name, pass, detail = "") {
  const item = { name, pass: Boolean(pass), detail };
  checks.push(item);
  console.log(item.pass ? "PASS" : "FAIL", name, detail);
  if (!item.pass) findings.push(item);
}

function getHeaders(name, response) {
  const h = response.headers();
  headers[name] = {
    status: response.status(), contentType: h["content-type"] || null, csp: h["content-security-policy"] || null,
    xFrame: h["x-frame-options"] || null, nosniff: h["x-content-type-options"] || null, referrer: h["referrer-policy"] || null,
    permissions: h["permissions-policy"] || null, cache: h["cache-control"] || null, hsts: h["strict-transport-security"] || null
  };
  return h;
}

function checkStatic(name, h) {
  check(name + " CSP", Boolean(h["content-security-policy"]?.includes("script-src 'self'")));
  check(name + " X-Frame-Options", h["x-frame-options"]?.toLowerCase() === "deny");
  check(name + " nosniff", h["x-content-type-options"]?.toLowerCase() === "nosniff");
  check(name + " Referrer-Policy", h["referrer-policy"] === "strict-origin-when-cross-origin");
  check(name + " Permissions-Policy", Boolean(h["permissions-policy"]));
  check(name + " host-only HSTS", h["strict-transport-security"] === "max-age=31536000", h["strict-transport-security"] || "missing");
}

async function main() {
  const base = new URL(BASE_URL);
  check("staging URL is HTTPS", base.protocol === "https:");
  check("target is approved staging Worker", base.hostname === EXPECTED_HOST, base.hostname);
  assert.equal(base.protocol, "https:");
  assert.equal(base.hostname, EXPECTED_HOST);
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on("console", m => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300)); });
    page.on("pageerror", e => pageErrors.push(String(e.message || e).slice(0, 300)));
    page.on("requestfailed", r => {
      const u = new URL(r.url());
      if (u.hostname === EXPECTED_HOST && ["document", "script", "stylesheet", "image", "font"].includes(r.resourceType())) {
        failedRequests.push({ path: u.pathname, type: r.resourceType(), error: r.failure()?.errorText || "unknown" });
      }
    });
    page.on("request", r => {
      const u = new URL(r.url());
      if (u.hostname !== EXPECTED_HOST) return;
      if (!["GET", "HEAD"].includes(r.method())) nonReadRequests.push({ method: r.method(), path: u.pathname });
      if (["GET", "HEAD"].includes(r.method())
          && (u.pathname.startsWith("/api/workspace/") || u.pathname === "/api/assistant/context")) {
        workspaceBootstrapRequests.push({ method: r.method(), path: u.pathname });
      }
    });
    page.on("response", r => {
      const u = new URL(r.url());
      if (u.hostname === EXPECTED_HOST && r.status() >= 400 && ["document", "script", "stylesheet", "image", "font"].includes(r.request().resourceType())) {
        failedResponses.push({ status: r.status(), path: u.pathname, type: r.request().resourceType() });
      }
    });

    // The staging Worker may still be propagating a version deployed seconds
    // ago by the deploy job. Retry the first navigation so a propagation window
    // is not reported as a product failure; persistent breakage still fails
    // after all attempts and every later assertion stays strict.
    let home = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await page.goto(BASE_URL + "/", { waitUntil: "networkidle", timeout: 20000 });
        if (response && response.status() === 200) { home = response; break; }
        check("staging first-load attempt " + attempt, false, "HTTP " + (response ? response.status() : "no response"));
      } catch (error) {
        check("staging first-load attempt " + attempt, false, String(error?.message || error).slice(0, 200));
      }
      if (attempt < 3) await page.waitForTimeout(5000);
    }
    assert.ok(home, "staging homepage did not return HTTP 200 within 3 attempts");
    const hh = getHeaders("html", home);
    check("homepage HTTP 200", home.status() === 200, String(home.status()));
    checkStatic("HTML", hh);
    const html = await home.text();

    // ---------------------------------------------------------------- homepage
    // The public homepage is a product landing page. It must stay separate
    // from the chat interface and give clear routes to the assistant and tools.
    const heroText = (await page.locator("#hero").innerText()).toLowerCase();
    check("homepage shows product branding and hero content",
      await page.locator(".brand").first().isVisible() &&
      (await page.locator("#hero-title").isVisible()) &&
      (await page.title()).includes("Smart Bioinformatics AI") &&
      heroText.includes("explore. analyze.") && heroText.includes("discover."),
      await page.title());
    check("homepage has a prominent AI Assistant link",
      await page.locator('.nav-start-action[href="research-assistant.html"]').isVisible() &&
      await page.locator('#hero .hero-actions a[href="research-assistant.html"]').isVisible());
    check("homepage has a clear Tools catalogue link",
      await page.locator('#hero .hero-actions a[href="tools.html#tools"]').isVisible());
    const mainText = (await page.locator("main").innerText()).toLowerCase();
    check("homepage states that no account or workspace setup is required",
      /no account[^.]*workspace setup required/i.test(mainText), mainText.match(/no account[^.]*required/i)?.[0] || "");
    check("homepage remains a landing page, not a forced chat interface",
      await page.locator("#ra-model-input").count() === 0 &&
      await page.locator("#ra-message-list").count() === 0);
    check("homepage navigation marks the Home destination as current",
      await page.locator('#primary-nav a[href="index.html"]').count() === 1 &&
      await page.locator('#primary-nav a[href="index.html"]').innerText() === "Home" &&
      await page.locator('#primary-nav a[href="index.html"][aria-current]').count() === 1);
    check("primary navigation has no workspace or workbench destinations",
      await page.locator('#primary-nav a[href="workspace.html"], #primary-nav a[href="workbench.html"]').count() === 0);
    check("primary navigation links to the AI Assistant and evidence page",
      await page.locator('#primary-nav a[href="research-assistant.html"]').count() === 1 &&
      await page.locator('#primary-nav a[href="research-use.html"]').count() === 1);
    await page.screenshot({ path: resolve(OUT, "homepage-desktop.png"), fullPage: true });

    const analyzeGroup = page.locator('details.nav-group[data-nav-group="analyze"]');
    check("Analyze navigation group exists", await analyzeGroup.count() === 1);
    await analyzeGroup.locator("summary").click();
    const toolsLink = analyzeGroup.locator('a[href="tools.html#tools"]').first();
    check("sequence and analysis catalogue is available from Analyze", await toolsLink.isVisible());
    const toolsTarget = new URL(await toolsLink.getAttribute("href"), BASE_URL + "/");
    const expectedToolsPath = toolsTarget.pathname.replace(/\.html$/, "");
    await toolsLink.click();
    await page.waitForURL(url => url.pathname === expectedToolsPath, { timeout: 15000 });
    check("Analyze link opens the separate public tools page",
      new URL(page.url()).pathname === expectedToolsPath && (await page.title()).includes("Bioinformatics tools"), page.url());

    // ------------------------------------------------------------------- tools
    const assistantShortcut = page.locator(".floating-assistant");
    check("tools page links back to the AI assistant",
      await assistantShortcut.count() === 1 &&
      (await assistantShortcut.getAttribute("href")) === "research-assistant.html");
    const capabilityCopy = await page.locator("#analyze").innerText();
    check("phylogenetics card discloses the public one-click Galaxy route",
      capabilityCopy.includes("Public · one-click run") &&
      capabilityCopy.includes("incomplete runs are not shown as results"));
    check("protein card distinguishes precomputed evidence from live InterProScan",
      capabilityCopy.includes("Precomputed route available · live scan gated"));
    const phyloResponse = await page.request.get(BASE_URL + "/phylo");
    const phyloHtml = await phyloResponse.text();
    check("live phylogenetics page discloses the Galaxy route and no-fake-results policy",
      phyloResponse.status() === 200 && phyloHtml.includes("Galaxy Europe for MAFFT alignment and IQ-TREE inference") &&
      phyloHtml.includes("independent checks pass") && phyloHtml.includes("Incomplete runs are not presented as results"));
    check("live phylogenetics page no longer says the full workflow is unverified",
      !phyloHtml.includes("Full multi-step execution remains unverified"));
    const css = [...html.matchAll(/<link\b[^>]*href=["']([^"']+\.css(?:\?[^"']*)?)["']/gi)].map(m => m[1]);
    const js = [...html.matchAll(/<script\b[^>]*src=["']([^"']+\.js(?:\?[^"']*)?)["']/gi)].map(m => m[1]);
    check("homepage has CSS asset", css.length > 0);
    check("homepage has JavaScript asset", js.length > 0);
    for (const [kind, refs] of [["css", css], ["js", js]]) for (const ref of refs) {
      const url = new URL(ref, BASE_URL + "/");
      const response = await page.request.get(url.toString());
      const h = getHeaders(kind, response);
      check(kind.toUpperCase() + " asset HTTP 200", response.status() === 200, url.pathname);
      checkStatic(kind.toUpperCase(), h);
    }
    const api = await page.request.get(BASE_URL + "/api/tools/catalog");
    const ah = getHeaders("api", api);
    check("tool catalog API HTTP 200", api.status() === 200, String(api.status()));
    check("API CSP present", Boolean(ah["content-security-policy"]));
    check("API nosniff", ah["x-content-type-options"]?.toLowerCase() === "nosniff");
    check("API Referrer-Policy", Boolean(ah["referrer-policy"]));
    check("API Cache-Control no-store", /no-store/i.test(ah["cache-control"] || ""));
    check("API host-only HSTS", ah["strict-transport-security"] === "max-age=31536000", ah["strict-transport-security"] || "missing");
    let valid = false;
    try { const body = await api.json(); valid = typeof body.catalog_version === "string" && Array.isArray(body.tools) && body.tools.length > 0; } catch {}
    check("tool catalog JSON shape", valid);

    await page.goto(BASE_URL + "/tools.html", { waitUntil: "networkidle" });
    // The FASTA test is browser-local: no uploaded file, provider call or scientific job.
    await page.locator("#load-example").click();
    await page.locator("#run-primary").click();
    await page.locator("#result-status").waitFor({ state: "visible" });
    check("local FASTA validation passes", (await page.locator("#result-status").innerText()).trim() === "All records valid");
    await page.screenshot({ path: resolve(OUT, "fasta-validation-desktop.png"), fullPage: true });
    await page.locator('[data-tool="statistics"]').click();
    await page.locator("#run-primary").click();
    await page.waitForFunction(() => document.querySelector("#result-status")?.textContent?.trim() === "Statistics calculated"
      && document.querySelector("#results-title")?.textContent?.trim() === "Sequence statistics", null, { timeout: 10000 });
    const summary = await page.locator("#summary-cards").innerText();
    check("local sequence statistics pass", summary.includes("Analyzed sequences") && summary.includes("N50"));
    await page.screenshot({ path: resolve(OUT, "sequence-statistics-desktop.png"), fullPage: true });

    // ---------------------------------------------------------------- assistant
    // The AI Assistant is its own destination. Navigate to it explicitly.
    const assistantResponse = await page.goto(BASE_URL + "/research-assistant.html", { waitUntil: "networkidle", timeout: 20000 });
    check("AI assistant page HTTP 200", assistantResponse?.status() === 200, String(assistantResponse?.status()));
    check("assistant has the chat, attachment and identity elements",
      await page.locator("#ra-message-list").count() === 1 &&
      await page.locator("#ra-model-input").count() === 1 &&
      await page.locator("#ra-sequence-file").count() === 1 &&
      await page.locator("#ra-identity-note").count() === 1);
    const identityText = (await page.locator("#ra-identity-note").textContent()) || "";
    check("assistant states that no account or workspace is required",
      /no account or workspace (?:is )?required/i.test(identityText), identityText.trim());
    check("assistant composer is visible and usable",
      await page.locator("#ra-composer").isVisible() &&
      await page.locator("#ra-model-input").isVisible() &&
      await page.locator("#ra-model-input").isEnabled() &&
      await page.locator("#ra-model-input").getAttribute("readonly") === null &&
      await page.locator("#ra-send-model").count() === 1);
    check("assistant does not require project or workspace setup",
      await page.locator(".ra-project-bar").isHidden() &&
      await page.locator("details.ra-advanced-planner").isHidden());
    check("assistant navigation labels and destinations are consistent",
      await page.locator('#primary-nav a[href="index.html"]').count() === 1 &&
      (await page.locator('#primary-nav a[href="index.html"]').innerText()).trim() === "Home" &&
      await page.locator('#primary-nav a[href="index.html"][aria-current]').count() === 0 &&
      await page.locator('#primary-nav a[href="research-assistant.html"]').count() === 1 &&
      (await page.locator('#primary-nav a[href="research-assistant.html"]').innerText()).trim() === "AI Assistant" &&
      await page.locator('#primary-nav a[href="research-assistant.html"][aria-current]').count() === 1 &&
      await page.locator('#primary-nav [aria-current]').count() === 1 &&
      await page.locator('details.nav-group[data-nav-group="analyze"] a[href="tools.html#tools"]').count() === 1);
    await page.waitForFunction(() => {
      const text = document.querySelector("#ra-chat-state")?.textContent?.trim() || "";
      return text && text !== "Checking model" && text !== "Sending…";
    }, null, { timeout: 10000 });
    const chatState = (await page.locator("#ra-chat-state").innerText()).trim();
    const bannerTitle = (await page.locator("#ra-provider-title").innerText()).trim();
    const providerResponse = await page.request.get(BASE_URL + "/api/assistant/status");
    let providerStatus = null;
    try { providerStatus = await providerResponse.json(); } catch {}
    check("assistant initialized without an account",
      await page.locator("#ra-identity-note").count() === 1 &&
      workspaceBootstrapRequests.length === 0 &&
      ["Available", "Status unconfirmed"].includes(chatState), chatState);
    check("assistant provider status API is reachable anonymously",
      providerResponse.status() === 200 &&
      providerStatus?.provider === "ninerouter" &&
      typeof providerStatus?.available === "boolean", JSON.stringify({ status: providerResponse.status(), provider: providerStatus?.provider, available: providerStatus?.available }));
    check("assistant represents provider availability honestly",
      ["Model available", "Provider status unconfirmed"].includes(bannerTitle) &&
      (bannerTitle !== "Model available" || providerStatus?.available === true),
      JSON.stringify({ bannerTitle, serverAvailable: providerStatus?.available, reason: providerStatus?.reason ?? null }));
    check("router selects the model without requiring visitor choice",
      providerStatus?.available !== true ||
      (typeof providerStatus?.selected_model === "string" && providerStatus.selected_model.length > 0),
      providerStatus?.selected_model ?? "provider unavailable");
    await page.screenshot({ path: resolve(OUT, "assistant-public-desktop.png"), fullPage: true });

    const hsts = Object.values(headers).map(v => v.hsts);
    check("host-only HSTS present on all sampled HTTPS responses",
      hsts.length > 0 && hsts.every(v => v === "max-age=31536000"),
      JSON.stringify(hsts));
    check("no first-party static request failed", failedRequests.length === 0, JSON.stringify(failedRequests));
    check("no first-party static 4xx/5xx response", failedResponses.length === 0, JSON.stringify(failedResponses));
    check("no first-party non-GET request", nonReadRequests.length === 0, JSON.stringify(nonReadRequests));
    check("no workspace or project bootstrap request", workspaceBootstrapRequests.length === 0, JSON.stringify(workspaceBootstrapRequests));
    check("no browser console errors", consoleErrors.length === 0, JSON.stringify(consoleErrors));
    check("no uncaught page exceptions", pageErrors.length === 0, JSON.stringify(pageErrors));
  } finally { await browser.close(); }
}

let fatal = null;
try { await main(); } catch (error) {
  fatal = String(error?.stack || error).slice(0, 1200);
  findings.push({ name: "staging smoke did not complete", pass: false, detail: fatal });
  console.error("FAIL staging smoke", fatal);
} finally {
  await mkdir(OUT, { recursive: true });
  await writeFile(resolve(OUT, "staging-smoke.json"), JSON.stringify({
    generated_at: new Date().toISOString(), target: BASE_URL,
    evidence_grade: "REAL STAGING BROWSER SMOKE; homepage, public assistant page and local FASTA analysis only",
    hsts_policy: "Strict-Transport-Security: max-age=31536000; host-only; no includeSubDomains or preload",
    prohibited_external_submissions: 0, checks, findings, console_errors: consoleErrors, page_errors: pageErrors,
    failed_first_party_requests: failedRequests, failed_first_party_responses: failedResponses, non_read_requests: nonReadRequests,
    workspace_bootstrap_requests: workspaceBootstrapRequests, response_headers: headers, fatal_error: fatal
  }, null, 2));
}
if (findings.length || fatal) process.exitCode = 1; else console.log("STAGING_BROWSER_SMOKE: PASS");
