import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
if (BASE !== "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev") {
  throw new Error("Refusing to run against anything except the approved staging Worker.");
}

// This exact id is the repository's explicitly allowlisted public demo run.
// It is a real, already-stored execution. This test retrieves it read-only;
// it does not re-run a scientific workflow.
const RUN_ID = "job_a8817e35d7534d98";
const email = "sba-microbiome-demo-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const submissionRequests = [];
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();

// Store only method + pathname. Do not capture URL query strings, cookies,
// headers, request bodies, stored result bodies or private values.
page.on("request", (request) => {
  if (request.method() !== "POST") return;
  let pathname = "";
  try { pathname = new URL(request.url()).pathname; } catch { return; }
  if (
    /\/api\/ai\/workflows\/microbiome\/(run|advance|resume-stages|continue-stages|import-job)\/?$/.test(pathname)
    || /\/api\/providers\/jobs\/?$/.test(pathname)
    || /\/api\/providers\/galaxy\/upload\/?$/.test(pathname)
  ) submissionRequests.push({ method: request.method(), path: pathname });
});

try {
  // Normal researcher identity, with no operator-token shortcut.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging Microbiome Demo QA");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  await page.waitForFunction(() => /Signed in as .*server-verified/.test(
    document.getElementById("wb-session-identity")?.textContent || ""
  ), null, { timeout: 30000 });

  const auth = await page.evaluate(async () => {
    const response = await fetch("/api/auth/get-session", { credentials: "same-origin" });
    const body = await response.json();
    const identityResponse = await fetch("/api/assistant/identity", { credentials: "same-origin" });
    const identity = await identityResponse.json();
    return {
      session_http: response.status,
      session_verified: typeof body?.user?.id === "string",
      identity_http: identityResponse.status,
      authenticated: identity?.authenticated === true,
      identity_mode: identity?.mode
    };
  });
  assert.equal(auth.session_http, 200);
  assert.equal(auth.session_verified, true);
  assert.equal(auth.identity_http, 200);
  assert.equal(auth.authenticated, true);
  assert.equal(auth.identity_mode, "human_session");

  const provider = await page.evaluate(async () => {
    const response = await fetch("/api/assistant/status", { credentials: "same-origin" });
    const body = await response.json();
    return {
      http_status: response.status,
      available: body?.available === true,
      reachable: body?.reachable === true,
      selected_model: typeof body?.selected_model === "string" ? body.selected_model : null,
      model_count: Number.isFinite(body?.model_count) ? body.model_count : null
    };
  });
  assert.equal(provider.http_status, 200);
  assert.equal(provider.available, true);
  assert.equal(provider.reachable, true);
  assert.equal(provider.selected_model, "auto");
  assert.ok(provider.model_count > 0);

  // First verify the actual stored artifact through the existing owner-gated
  // endpoint, extracting only stable, aggregate facts from the public demo.
  const stored = await page.evaluate(async (runId) => {
    const response = await fetch("/api/ai/workflows/microbiome/result?run_id=" + encodeURIComponent(runId), {
      credentials: "same-origin", headers: { Accept: "application/json" }
    });
    const body = await response.json();
    return {
      http_status: response.status,
      run_id_matches: body?.run_id === runId,
      status: typeof body?.status === "string" ? body.status : null,
      access: typeof body?.access === "string" ? body.access : null,
      execution_mode: typeof body?.execution_mode === "string" ? body.execution_mode : null,
      integrity_valid: body?.integrity?.valid === true,
      samples: Number.isFinite(body?.asv?.sample_count) ? body.asv.sample_count : null,
      features: Number.isFinite(body?.asv?.feature_count) ? body.asv.feature_count : null,
      assignable_reads: Number.isFinite(body?.asv?.total_assignable_reads) ? body.asv.total_assignable_reads : null,
      alpha_samples: Array.isArray(body?.alpha?.samples) ? body.alpha.samples.length : null,
      beta_metric: typeof body?.beta?.metric === "string" ? body.beta.metric : null,
      pcoa_axes: Array.isArray(body?.pcoa?.axes) ? body.pcoa.axes.length : null
    };
  }, RUN_ID);
  assert.equal(stored.http_status, 200);
  assert.equal(stored.run_id_matches, true);
  assert.equal(stored.access, "public_demo");
  assert.equal(stored.status, "succeeded");
  assert.equal(stored.execution_mode, "real");
  assert.equal(stored.integrity_valid, true);
  assert.equal(stored.samples, 34);
  assert.equal(stored.features, 702);
  assert.equal(stored.assignable_reads, 134820);
  assert.equal(stored.alpha_samples, 34);
  assert.equal(stored.beta_metric, "bray_curtis");
  assert.equal(stored.pcoa_axes, 3);

  // Ask the real Research Assistant to retrieve that same public demo using
  // microbiome.get_result and render the stored metrics/charts. This is a
  // second read-only access of the same stored row, not a workflow submission.
  await page.goto(BASE + "/research-assistant.html", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const input = document.getElementById("ra-model-input");
    return input && !input.disabled;
  }, null, { timeout: 60000 });

  const responsePromise = page.waitForResponse((response) => {
    try {
      return new URL(response.url()).pathname === "/api/assistant/chat"
        && response.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 180000 });

  const prompt = "Retrieve and visualize the stored public demonstration microbiome result "
    + RUN_ID + ". Report the actual alpha-diversity, PCoA and Bray-Curtis evidence from the stored output. "
    + "This is a stored result lookup, not a new scientific execution.";
  await page.fill("#ra-model-input", prompt);
  await page.click("#ra-send-model");
  const response = await responsePromise;
  assert.equal(response.status(), 200);
  assert.match(response.headers()["content-type"] || "", /text\/event-stream/i);

  await page.waitForFunction(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    const tool = message?.querySelector(".ra-tool-success strong");
    const visual = message?.querySelector(".ra-visualization");
    return tool?.textContent.trim() === "microbiome.get_result" && visual;
  }, null, { timeout: 180000 });
  await page.waitForFunction(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    return (message?.querySelector(".ra-message-body")?.textContent ?? "").trim().length > 0;
  }, null, { timeout: 180000 });

  const ui = await page.evaluate(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    const activity = message?.querySelector(".ra-tool-success");
    const visual = message?.querySelector(".ra-visualization");
    const metrics = [...(visual?.querySelectorAll(".ra-viz-metric") ?? [])].map((node) => ({
      label: node.querySelector(".ra-viz-metric-label")?.textContent ?? "",
      value: node.querySelector(".ra-viz-metric-value")?.textContent ?? "",
      unit: node.querySelector(".ra-viz-metric-unit")?.textContent ?? ""
    }));
    const charts = [...(visual?.querySelectorAll(".ra-viz-chart h5") ?? [])].map((node) => node.textContent ?? "");
    return {
      assistant_label: message?.querySelector(".ra-message-label")?.textContent ?? "",
      reply_present: (message?.querySelector(".ra-message-body")?.textContent ?? "").trim().length > 0,
      tool_id: activity?.querySelector("strong")?.textContent.trim() ?? "",
      tool_summary: activity?.querySelector("p")?.textContent ?? "",
      execution_location: activity?.querySelector("span")?.textContent ?? "",
      visualization_title: visual?.querySelector(".ra-viz-heading h4")?.textContent ?? "",
      visualization_subtitle: visual?.querySelector(".ra-viz-heading p")?.textContent ?? "",
      metrics,
      charts
    };
  });

  assert.match(ui.assistant_label, /model response.*real provider/i);
  assert.equal(ui.reply_present, true);
  assert.equal(ui.tool_id, "microbiome.get_result");
  assert.match(ui.execution_location, /Completed in Worker/i);
  assert.match(ui.tool_summary, /Allowlisted public demo result/);
  assert.match(ui.tool_summary, /stored output only, no new execution/);
  assert.equal(ui.visualization_title, "Microbiome result overview");
  assert.equal(ui.visualization_subtitle, "Allowlisted public demo · stored run output (no new execution)");
  const metric = (name) => ui.metrics.find((entry) => entry.label === name);
  assert.equal(metric("ASVs / features")?.value, "702");
  assert.equal(metric("Samples")?.value, "34");
  assert.equal(metric("Alpha-diversity samples")?.value, "34");
  assert.equal(metric("PCoA axes")?.value, "3");
  assert.ok(ui.charts.includes("Shannon diversity by sample"));
  assert.ok(ui.charts.includes("PCoA — first two reported axes"));
  assert.ok(ui.charts.includes("Bray–Curtis distance matrix"));
  assert.deepEqual(submissionRequests, [], "Stored result retrieval must not submit a new workflow.");

  // Safe evidence only. The original samples/taxonomy/coordinates/feature table
  // and model prose are intentionally not logged.
  console.log("LIVE_STAGING_MICROBIOME_STORED_RESULT " + JSON.stringify({
    auth: {
      session_http: auth.session_http,
      identity_http: auth.identity_http,
      authenticated: auth.authenticated
    },
    provider,
    stored_result: stored,
    assistant_chat: { http_status: response.status(), content_type: "text/event-stream", rendered_reply: ui.reply_present },
    worker_tool: {
      id: ui.tool_id,
      execution_location: "Worker",
      summary: ui.tool_summary,
      visualization_subtitle: ui.visualization_subtitle,
      metrics: ui.metrics,
      charts: ui.charts
    },
    browser_submission_requests: submissionRequests.length,
    new_scientific_execution: false
  }));
} finally {
  await context.close();
  await browser.close();
}
