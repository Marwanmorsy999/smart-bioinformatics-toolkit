import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
if (BASE !== "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev") {
  throw new Error("Refusing to run against anything except the approved staging Worker.");
}

// Synthetic, tiny, internally consistent FASTQ/barcode/metadata input.
// One read (40 nt), one barcode (8 nt), one sample, one metadata row.
const READ_SEQUENCE = "ACGT".repeat(10);
const READ_QUALITY = "I".repeat(READ_SEQUENCE.length);
const BARCODE_SEQUENCE = "ACGTACGT";
const BARCODE_QUALITY = "I".repeat(BARCODE_SEQUENCE.length);
const READS = "@instrument-read-01\n" + READ_SEQUENCE + "\n+\n" + READ_QUALITY;
const BARCODES = "@instrument-barcode-01\n" + BARCODE_SEQUENCE + "\n+\n" + BARCODE_QUALITY;
const METADATA = "sample-id\tbarcode-sequence\tGroup\nsample_01\t" + BARCODE_SEQUENCE + "\tcase";
const PROMPT = [
  "Please validate this 16S FASTQ, barcode and sample-metadata input only.",
  "Do not submit a Galaxy workflow or transfer these reads.",
  "Reads:",
  READS,
  "Barcodes:",
  BARCODES,
  "Metadata:",
  METADATA
].join("\n");

const email = "sba-microbiome-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const submissionRequests = [];
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();

// Record only method + pathname. Never capture request bodies, headers, cookies,
// raw inputs, provider response bodies, full URLs or query strings.
page.on("request", (request) => {
  let pathname = "";
  try { pathname = new URL(request.url()).pathname; } catch { return; }
  if (request.method() !== "POST") return;
  if (
    /\/api\/ai\/workflows\/microbiome\/(run|advance|resume-stages|continue-stages|import-job)\/?$/.test(pathname)
    || /\/api\/providers\/jobs\/?$/.test(pathname)
    || /\/api\/providers\/galaxy\/upload\/?$/.test(pathname)
  ) {
    submissionRequests.push({ method: request.method(), path: pathname });
  }
});

try {
  // Authenticate using the existing Workbench form and Better Auth session.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging Microbiome QA");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  await page.waitForFunction(() => /Signed in as .*server-verified/.test(
    document.getElementById("wb-session-identity")?.textContent || ""
  ), null, { timeout: 30000 });

  const auth = await page.evaluate(async () => {
    const [sessionResponse, identityResponse] = await Promise.all([
      fetch("/api/auth/get-session", { credentials: "same-origin" }),
      fetch("/api/assistant/identity", { credentials: "same-origin" })
    ]);
    const session = await sessionResponse.json();
    const identity = await identityResponse.json();
    return {
      session_http: sessionResponse.status,
      session_verified: typeof session?.user?.id === "string",
      identity_http: identityResponse.status,
      authenticated: identity?.authenticated === true,
      mode: identity?.mode
    };
  });
  assert.equal(auth.session_http, 200);
  assert.equal(auth.session_verified, true);
  assert.equal(auth.identity_http, 200);
  assert.equal(auth.authenticated, true);
  assert.equal(auth.mode, "human_session");

  // Confirm the real, server-owned 9Router auto path is available.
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

  // Send the private synthetic inputs through the actual Research Assistant.
  // Raw FASTQ/barcode/metadata bytes are processed by the Worker; the privacy
  // boundary redacts them from the model-bound message/history.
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

  await page.fill("#ra-model-input", PROMPT);
  await page.click("#ra-send-model");
  const response = await responsePromise;
  const contentType = response.headers()["content-type"] || "";
  assert.equal(response.status(), 200);
  assert.match(contentType, /text\/event-stream/i);

  // A Worker tool event is delivered before the final model explanation. Wait
  // for both, not just the first event, before inspecting the UI.
  await page.waitForFunction(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    const tool = message?.querySelector(".ra-tool-success strong");
    return tool?.textContent.trim() === "microbiome.validate";
  }, null, { timeout: 180000 });
  await page.waitForFunction(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    return (message?.querySelector(".ra-message-body")?.textContent ?? "").trim().length > 0;
  }, null, { timeout: 180000 });

  const evidence = await page.evaluate(() => {
    const message = [...document.querySelectorAll("#ra-message-list li.ra-message.chat")].at(-1);
    const body = message?.querySelector(".ra-message-body")?.textContent ?? "";
    const label = message?.querySelector(".ra-message-label")?.textContent ?? "";
    const activity = message?.querySelector(".ra-tool-success");
    return {
      assistant_label: label,
      reply_present: body.trim().length > 0,
      tool_id: activity?.querySelector("strong")?.textContent.trim() ?? "",
      execution_location: activity?.querySelector("span")?.textContent ?? "",
      tool_summary: activity?.querySelector("p")?.textContent ?? ""
    };
  });

  assert.match(evidence.assistant_label, /model response.*real provider/i);
  assert.equal(evidence.reply_present, true);
  assert.equal(evidence.tool_id, "microbiome.validate");
  assert.match(evidence.execution_location, /Completed in Worker/i);
  assert.match(evidence.tool_summary, /Reviewed 1 sample\(s\)/i);
  assert.match(evidence.tool_summary, /trim-left 0/i);
  assert.match(evidence.tool_summary, /trunc-len 40/i);
  assert.match(evidence.tool_summary, /No workflow was submitted/i);
  assert.deepEqual(submissionRequests, [],
    "The browser must not call any Microbiome run/advance/import or Galaxy upload endpoint.");

  // Safe report: only aggregate facts and route status. No FASTQ, barcode,
  // metadata, sample identifiers, session data or raw model text are emitted.
  console.log("LIVE_STAGING_MICROBIOME_VALIDATION " + JSON.stringify({
    auth: {
      session_http: auth.session_http,
      session_verified: auth.session_verified,
      identity_http: auth.identity_http,
      authenticated: auth.authenticated
    },
    provider,
    assistant_chat: {
      http_status: response.status(),
      content_type: "text/event-stream",
      rendered_reply: evidence.reply_present
    },
    worker_tool: {
      id: evidence.tool_id,
      execution_location: "Worker",
      status: "ok",
      summary: evidence.tool_summary
    },
    browser_submission_requests: submissionRequests.length,
    external_scientific_job_submitted: false
  }));
} finally {
  await context.close();
  await browser.close();
}
