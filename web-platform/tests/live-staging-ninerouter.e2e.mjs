import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
if (!BASE.startsWith("https://smart-bioinformatics-toolkit-staging.") || !BASE.endsWith(".workers.dev")) {
  throw new Error("Refusing to run: STAGING_BASE_URL is not the approved staging Worker host.");
}

const email = "sba-live-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const report = {};
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();

async function request(path, method = "GET", payload = undefined) {
  return page.evaluate(async ({ path, method, payload }) => {
    const options = { method, credentials: "same-origin", headers: { Accept: "application/json" } };
    if (payload !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(payload);
    }
    const response = await fetch(path, options);
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* non-JSON response */ }
    const headers = {};
    for (const name of ["cf-ray", "x-error-detail", "x-governor-reason", "x-assistant-error", "x-provider"]) {
      const value = response.headers.get(name);
      if (value) headers[name] = value;
    }
    return { status: response.status, ok: response.ok, body, headers, body_length: text.length };
  }, { path, method, payload });
}

function safeError(result) {
  let detail = {};
  try { detail = JSON.parse(result.headers?.["x-error-detail"] || "{}"); } catch { detail = {}; }
  const diag = detail && typeof detail.diagnostic === "object" ? detail.diagnostic : {};
  return {
    http_status: result.status,
    error_code: typeof detail.code === "string" ? detail.code : null,
    reason: typeof detail.reason === "string" ? detail.reason : null,
    cloudflare_1xxx: typeof diag.cloudflare_1xxx === "string" ? diag.cloudflare_1xxx : null,
    cf_error_type: typeof diag["cf-error-type"] === "string" ? diag["cf-error-type"] : null,
    cf_ray: typeof diag["cf-ray"] === "string" ? diag["cf-ray"] : (result.headers?.["cf-ray"] || null),
    governor_reason: result.headers?.["x-governor-reason"] || null,
    assistant_error: result.headers?.["x-assistant-error"] || null
  };
}

function usageRequestCount(result) {
  return result?.body?.status?.ninerouter?.units?.requests ?? null;
}

try {
  // Create the test researcher only through the deployed Workbench signup UI.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging QA Researcher");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  try {
    await page.waitForFunction(() => /Signed in as .*server-verified/.test(
      document.getElementById("wb-session-identity")?.textContent || ""
    ), null, { timeout: 30000 });
  } catch {
    throw new Error("The deployed Workbench signup flow did not establish a server-verified researcher session.");
  }

  let session = await request("/api/auth/get-session");
  assert.equal(session.status, 200, "Better Auth get-session must return HTTP 200.");
  assert.equal(typeof session.body?.user?.id, "string", "Better Auth must return a real server-side user id.");
  const cookieNames = (await context.cookies(BASE)).map((cookie) => cookie.name);
  assert.ok(cookieNames.some((name) => /session_token/.test(name)), "An HttpOnly Better Auth session cookie must be present.");
  let identity = await request("/api/assistant/identity");
  assert.equal(identity.status, 200, "Assistant identity must return HTTP 200.");
  assert.equal(identity.body?.authenticated, true, "Assistant identity must recognize the authenticated human.");
  assert.equal(identity.body?.mode, "human_session");
  assert.ok(typeof identity.body?.account_scope === "string" && identity.body.account_scope.startsWith("scope_"));
  report.signup = { session_http: session.status, identity_http: identity.status, authenticated: true, session_cookie_present: true };

  // Exercise the normal sign-out/sign-in controls too; never copy or persist cookie material.
  await page.click("#wb-auth-signout");
  try {
    await page.waitForFunction(() => /Not signed in/.test(
      document.getElementById("wb-session-identity")?.textContent || ""
    ), null, { timeout: 30000 });
  } catch {
    throw new Error("The Workbench sign-out control did not return the browser to its signed-out state.");
  }
  await page.click("#wb-auth-signin");
  try {
    await page.waitForFunction(() => /Signed in as .*server-verified/.test(
      document.getElementById("wb-session-identity")?.textContent || ""
    ), null, { timeout: 30000 });
  } catch {
    throw new Error("The Workbench sign-in control did not restore the server-verified researcher session.");
  }
  session = await request("/api/auth/get-session");
  identity = await request("/api/assistant/identity");
  assert.equal(session.status, 200);
  assert.equal(typeof session.body?.user?.id, "string");
  assert.equal(identity.status, 200);
  assert.equal(identity.body?.authenticated, true);
  report.login = { session_http: session.status, identity_http: identity.status, authenticated: true };

  // Read current governor counters before the single direct provider chat request.
  const usageBefore = await request("/api/providers/usage");
  const beforeRequests = usageRequestCount(usageBefore);
  report.usage_before = {
    http_status: usageBefore.status,
    requests_used: Number.isFinite(beforeRequests?.used) ? beforeRequests.used : null,
    requests_reserved: Number.isFinite(beforeRequests?.reserved) ? beforeRequests.reserved : null
  };

  // This live status check performs real 9Router model discovery; it is not a mock.
  const assistantStatus = await request("/api/assistant/status");
  report.assistant_status = {
    http_status: assistantStatus.status,
    available: assistantStatus.body?.available === true,
    reachable: assistantStatus.body?.reachable === true,
    reason: typeof assistantStatus.body?.reason === "string" ? assistantStatus.body.reason : null,
    model_count: Number.isFinite(assistantStatus.body?.model_count) ? assistantStatus.body.model_count : null,
    selected_model: typeof assistantStatus.body?.selected_model === "string" ? assistantStatus.body.selected_model : null,
    source: typeof assistantStatus.body?.source === "string" ? assistantStatus.body.source : null
  };

  // Omit model/provider routing overrides: the server uses the configured 9Router auto policy.
  const chatInput = {
    message: "In one concise sentence, what does a FASTA header identify?",
    category: "integration"
  };
  assert.equal(Object.hasOwn(chatInput, "model"), false);
  const providerChat = await request("/api/providers/chat", "POST", chatInput);
  const reply = typeof providerChat.body?.reply === "string" ? providerChat.body.reply : "";
  const usage = providerChat.body?.usage && typeof providerChat.body.usage === "object" ? providerChat.body.usage : {};
  report.provider_chat = {
    http_status: providerChat.status,
    provider: providerChat.body?.provider === "ninerouter" ? "ninerouter" : null,
    reply_chars: reply.length,
    reply_received: reply.trim().length > 0,
    usage_model: typeof usage.model === "string" ? usage.model : null,
    input_tokens: Number.isFinite(usage.input_tokens) ? usage.input_tokens : null,
    output_tokens: Number.isFinite(usage.output_tokens) ? usage.output_tokens : null,
    evidence_status: providerChat.body?.evidence_status ?? null,
    validated: providerChat.body?.validated ?? null,
    error: providerChat.status === 200 ? null : safeError(providerChat)
  };

  // Re-read durable D1-backed governor state. A successful request must be consumed,
  // no longer reserved, and have actual provider usage recorded.
  const usageAfter = await request("/api/providers/usage");
  const afterRequests = usageRequestCount(usageAfter);
  const beforeUsed = Number.isFinite(beforeRequests?.used) ? beforeRequests.used : null;
  const afterUsed = Number.isFinite(afterRequests?.used) ? afterRequests.used : null;
  report.usage_after = {
    http_status: usageAfter.status,
    requests_used: afterUsed,
    requests_reserved: Number.isFinite(afterRequests?.reserved) ? afterRequests.reserved : null,
    used_delta: beforeUsed !== null && afterUsed !== null ? afterUsed - beforeUsed : null,
    recorded_model: typeof usageAfter.body?.status?.ninerouter?.usage?.model === "string"
      ? usageAfter.body.status.ninerouter.usage.model : null,
    recorded_requests: Number.isFinite(usageAfter.body?.status?.ninerouter?.usage?.requests)
      ? usageAfter.body.status.ninerouter.usage.requests : null
  };

  // Emit only the pre-sanitized diagnostic allowlist on both success and failure.
  // No prompt, provider response body, URL, key, cookie, or Authorization data.
  console.log("LIVE_STAGING_9ROUTER_DIAGNOSTIC " + JSON.stringify({
    authenticated: report.login?.authenticated === true,
    assistant_status: report.assistant_status,
    provider_chat: report.provider_chat,
    usage_before: report.usage_before,
    usage_after: report.usage_after
  }));

  assert.equal(providerChat.status, 200, "The authenticated 9Router provider chat must return HTTP 200; sanitized diagnostic is in the run output.");
  assert.equal(report.provider_chat.provider, "ninerouter");
  assert.ok(report.provider_chat.reply_received, "The live provider must return non-empty model text.");
  assert.equal(report.provider_chat.evidence_status, "unverified");
  assert.equal(report.provider_chat.validated, false);
  assert.equal(usageAfter.status, 200, "The D1-backed usage/governor endpoint must remain available.");
  assert.ok(report.usage_after.used_delta >= 1, "The successful chat must increment the durable requests-used counter.");
  assert.equal(report.usage_after.requests_reserved, report.usage_before.requests_reserved ?? 0,
    "The completed chat must leave no leaked reservation.");
  assert.equal(report.usage_after.recorded_requests, 1,
    "The governor must record the upstream usage counters from this single provider response.");

  // Finally exercise the actual Research Assistant browser composer and SSE parser.
  // This is a separate harmless inference; no scientific input or external tool is supplied.
  await page.goto(BASE + "/research-assistant.html", { waitUntil: "domcontentloaded" });
  try {
    await page.waitForFunction(() => {
      const input = document.getElementById("ra-model-input");
      return input && !input.disabled;
    }, null, { timeout: 60000 });
  } catch {
    throw new Error("The Research Assistant composer did not become available after the authenticated live provider check.");
  }
  const assistantResponsePromise = page.waitForResponse((response) => {
    try {
      return new URL(response.url()).pathname === "/api/assistant/chat"
        && response.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 120000 });
  await page.fill("#ra-model-input", "In one concise sentence, what does GC content measure in a DNA sequence?");
  await page.click("#ra-send-model");
  const assistantResponse = await assistantResponsePromise;
  report.research_assistant = { http_status: assistantResponse.status(), response_stream_present: Boolean(assistantResponse.body) };
  assert.equal(assistantResponse.status(), 200, "The real Research Assistant SSE request must return HTTP 200.");
  try {
    await page.waitForFunction(() => {
      const messages = [...document.querySelectorAll("#ra-message-list li.ra-message.chat .ra-message-body")];
      return messages.some((node) => node.textContent.trim().length > 0);
    }, null, { timeout: 120000 });
  } catch {
    throw new Error("The Research Assistant did not render a non-empty real-provider response.");
  }
  const responseLabel = await page.locator("#ra-message-list li.ra-message.chat .ra-message-label").last().innerText();
  const responseText = await page.locator("#ra-message-list li.ra-message.chat .ra-message-body").last().innerText();
  assert.match(responseLabel, /Model response.*real provider/i);
  assert.ok(responseText.trim().length > 0);
  report.research_assistant.response_label_verified = true;
  report.research_assistant.reply_chars = responseText.length;
  report.research_assistant.unverified_phrase_marker = responseLabel;

  console.log("LIVE_STAGING_9ROUTER_ACCEPTANCE " + JSON.stringify(report));
} finally {
  await context.close();
  await browser.close();
}
