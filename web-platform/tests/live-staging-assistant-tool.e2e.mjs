import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
if (BASE !== "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev") {
  throw new Error("Refusing to run against anything except the approved staging Worker.");
}

// This fixture is synthetic and intentionally small: 1 record, 16 bases,
// equal A/T/G/C composition, expected GC=50%, total length=16, N50=16.
const FASTA = ">sbio_qa_sequence_01\nACGTACGTACGTACGT";
const PROMPT = "Please profile this DNA FASTA and report its actual sequence length, GC content and nucleotide composition:\n" + FASTA;
const email = "sba-tool-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();

try {
  // Use the deployed Workbench's normal human sign-up flow; no synthetic auth.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging Assistant Tool QA");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  await page.waitForFunction(() => /Signed in as .*server-verified/.test(
    document.getElementById("wb-session-identity")?.textContent || ""
  ), null, { timeout: 30000 });

  const session = await page.evaluate(async () => {
    const response = await fetch("/api/auth/get-session", { credentials: "same-origin" });
    const body = await response.json();
    return { status: response.status, user_id_present: typeof body?.user?.id === "string" };
  });
  assert.equal(session.status, 200);
  assert.equal(session.user_id_present, true);

  const identity = await page.evaluate(async () => {
    const response = await fetch("/api/assistant/identity", { credentials: "same-origin" });
    const body = await response.json();
    return { status: response.status, authenticated: body?.authenticated === true, mode: body?.mode };
  });
  assert.equal(identity.status, 200);
  assert.equal(identity.authenticated, true);
  assert.equal(identity.mode, "human_session");

  // Real 9Router live availability. A status probe alone does not run a tool.
  const provider = await page.evaluate(async () => {
    const response = await fetch("/api/assistant/status", { credentials: "same-origin" });
    const body = await response.json();
    return {
      status: response.status,
      available: body?.available === true,
      reachable: body?.reachable === true,
      reason: typeof body?.reason === "string" ? body.reason : null,
      detail: typeof body?.detail === "string" ? body.detail : null,
      selected_model: typeof body?.selected_model === "string" ? body.selected_model : null,
      model_count: Number.isFinite(body?.model_count) ? body.model_count : null
    };
  });
  assert.equal(provider.status, 200);
  assert.equal(provider.available, true, "The live 9Router model must be available: " + JSON.stringify(provider));
  assert.equal(provider.reachable, true);
  assert.equal(provider.selected_model, "auto", "Model routing remains server-owned and set to auto.");
  assert.ok(provider.model_count > 0);

  // Exercise the real Research Assistant UI. The Worker must run sequence-stats.profile
  // locally before asking 9Router to explain its bounded result summary.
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
  }, { timeout: 150000 });

  await page.fill("#ra-model-input", PROMPT);
  await page.click("#ra-send-model");
  const response = await responsePromise;
  const contentType = response.headers()["content-type"] || "";
  assert.equal(response.status(), 200, "The actual Assistant chat endpoint must stream HTTP 200.");
  assert.match(contentType, /text\/event-stream/i, "The response must use the real SSE protocol.");

  // Wait for the gateway tool event to be parsed, rendered, and retained in the UI.
  await page.waitForFunction(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    const tool = message?.querySelector(".ra-tool-success strong");
    const visualization = message?.querySelector(".ra-visualization");
    const body = message?.querySelector(".ra-message-body");
    return tool?.textContent.trim() === "sequence-stats.profile"
      && visualization && body?.textContent.trim().length > 0;
  }, null, { timeout: 150000 });

  const uiEvidence = await page.evaluate(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    const text = message?.querySelector(".ra-message-body")?.textContent ?? "";
    const label = message?.querySelector(".ra-message-label")?.textContent ?? "";
    const activity = message?.querySelector(".ra-tool-success");
    const toolId = activity?.querySelector("strong")?.textContent.trim() ?? "";
    const toolSummary = activity?.querySelector("p")?.textContent ?? "";
    const location = activity?.querySelector("span")?.textContent ?? "";
    const viz = message?.querySelector(".ra-visualization");
    const metrics = [...(viz?.querySelectorAll(".ra-viz-metric") ?? [])].map((node) => ({
      label: node.querySelector(".ra-viz-metric-label")?.textContent ?? "",
      value: node.querySelector(".ra-viz-metric-value")?.textContent ?? "",
      unit: node.querySelector(".ra-viz-metric-unit")?.textContent ?? ""
    }));
    const charts = [...(viz?.querySelectorAll(".ra-viz-chart h5") ?? [])].map((node) => node.textContent ?? "");
    return {
      assistant_label: label,
      reply_present: text.trim().length > 0,
      tool_id: toolId,
      tool_location: location,
      tool_summary: toolSummary,
      metrics,
      charts,
      visualization_kind: viz?.getAttribute("aria-label") ?? ""
    };
  });

  assert.match(uiEvidence.assistant_label, /model response.*real provider/i);
  assert.equal(uiEvidence.reply_present, true);
  assert.equal(uiEvidence.tool_id, "sequence-stats.profile");
  assert.match(uiEvidence.tool_location, /Completed in Worker/i);
  assert.match(uiEvidence.tool_summary, /1 of 1 record\(s\) valid; 0 invalid/i);
  const metricValue = (name) => uiEvidence.metrics.find((item) => item.label === name);
  assert.equal(metricValue("Total length")?.value, "16");
  assert.equal(metricValue("Mean GC content")?.value, "50");
  assert.equal(metricValue("Mean GC content")?.unit, "%");
  assert.ok(uiEvidence.charts.includes("Sequence length by record"));
  assert.ok(uiEvidence.charts.includes("GC content by record"));
  assert.ok(uiEvidence.charts.includes("Nucleotide composition"));

  // Repeat through the same live assistant session with a synthetic protein FASTA.
  // protein.validate is local Worker validation only; no UniProt lookup or InterProScan job.
  const proteinFasta = ">sbio_qa_protein_01\nMEEPQSDPSVEPPLSQETFSD";
  const proteinPrompt = "Please validate this protein FASTA and report its record count and residue length:\n" + proteinFasta;
  await page.waitForFunction(() => {
    const input = document.getElementById("ra-model-input");
    return input && !input.disabled;
  }, null, { timeout: 60000 });
  const proteinResponsePromise = page.waitForResponse((candidate) => {
    try {
      return new URL(candidate.url()).pathname === "/api/assistant/chat"
        && candidate.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 150000 });
  await page.fill("#ra-model-input", proteinPrompt);
  await page.click("#ra-send-model");
  const proteinResponse = await proteinResponsePromise;
  assert.equal(proteinResponse.status(), 200);
  assert.match(proteinResponse.headers()["content-type"] || "", /text\/event-stream/i);
  await page.waitForFunction(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    const tool = message?.querySelector(".ra-tool-success strong");
    const visualization = message?.querySelector(".ra-visualization");
    return tool?.textContent.trim() === "protein.validate" && visualization;
  }, null, { timeout: 150000 });
  await page.waitForFunction(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    return (message?.querySelector(".ra-message-body")?.textContent ?? "").trim().length > 0;
  }, null, { timeout: 150000 });

  const proteinEvidence = await page.evaluate(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    const label = message?.querySelector(".ra-message-label")?.textContent ?? "";
    const body = message?.querySelector(".ra-message-body")?.textContent ?? "";
    const activity = message?.querySelector(".ra-tool-success");
    const metrics = [...(message?.querySelectorAll(".ra-viz-metric") ?? [])].map((node) => ({
      label: node.querySelector(".ra-viz-metric-label")?.textContent ?? "",
      value: node.querySelector(".ra-viz-metric-value")?.textContent ?? "",
      unit: node.querySelector(".ra-viz-metric-unit")?.textContent ?? ""
    }));
    const charts = [...(message?.querySelectorAll(".ra-viz-chart h5") ?? [])].map((node) => node.textContent ?? "");
    return {
      assistant_label: label,
      reply_present: body.trim().length > 0,
      tool_id: activity?.querySelector("strong")?.textContent.trim() ?? "",
      tool_location: activity?.querySelector("span")?.textContent ?? "",
      tool_summary: activity?.querySelector("p")?.textContent ?? "",
      metrics, charts,
      visualization: message?.querySelector(".ra-visualization")?.getAttribute("aria-label") ?? ""
    };
  });
  assert.match(proteinEvidence.assistant_label, /model response.*real provider/i);
  assert.equal(proteinEvidence.reply_present, true);
  assert.equal(proteinEvidence.tool_id, "protein.validate");
  assert.match(proteinEvidence.tool_location, /Completed in Worker/i);
  assert.match(proteinEvidence.tool_summary, /1 record\(s\); 0 error\(s\)/i);
  const proteinMetric = (name) => proteinEvidence.metrics.find((item) => item.label === name);
  assert.equal(proteinMetric("Protein records")?.value, "1");
  assert.equal(proteinMetric("Total residues")?.value, "21");
  assert.ok(proteinEvidence.charts.includes("Protein length by record"));

  // The exact raw input is not included in this report, any CI output, or an artifact.
  // Report only aggregate measurements and UI/API status.
  console.log("LIVE_STAGING_ASSISTANT_TOOL_ACCEPTANCE " + JSON.stringify({
    auth: { signup: "server-verified", session_http: session.status, identity_http: identity.status },
    provider,
    assistant_chat: { http_status: response.status(), content_type: "text/event-stream", rendered_reply: true },
    worker_tool: {
      id: uiEvidence.tool_id,
      execution_location: "Worker",
      status: "ok",
      summary: uiEvidence.tool_summary
    },
    scientific_metrics: uiEvidence.metrics,
    chart_titles: uiEvidence.charts,
    visualization: uiEvidence.visualization_kind,
    protein_tool: {
      http_status: proteinResponse.status(),
      id: proteinEvidence.tool_id,
      execution_location: "Worker",
      status: "ok",
      summary: proteinEvidence.tool_summary,
      metrics: proteinEvidence.metrics,
      chart_titles: proteinEvidence.charts
    }
  }));
} finally {
  await context.close();
  await browser.close();
}
