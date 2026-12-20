import assert from "node:assert/strict";

const APPROVED_STAGING_URL = "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev";
const baseUrl = String(process.env.STAGING_BASE_URL || APPROVED_STAGING_URL).replace(/\/+$/, "");

if (baseUrl !== APPROVED_STAGING_URL) {
  throw new Error("Refusing to send a live inference request anywhere except the approved staging Worker.");
}

const timeout = AbortSignal.timeout(120_000);
const commonHeaders = {
  "Accept": "application/json",
  "Cache-Control": "no-store"
};

async function readJson(response, label) {
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${label} returned non-JSON content (HTTP ${response.status}).`);
  }
  return body;
}

// No browser context, cookies, account, project, or workspace identifier is
// created. This is the same anonymous HTTP path available to a public visitor.
const statusResponse = await fetch(`${baseUrl}/api/assistant/status`, {
  method: "GET",
  headers: commonHeaders,
  signal: timeout,
  redirect: "error"
});
assert.equal(statusResponse.status, 200, "Public assistant status must be readable anonymously.");
const status = await readJson(statusResponse, "Assistant status");
assert.equal(status.provider, "ninerouter", "The deployed assistant must use the configured 9Router adapter.");
assert.equal(status.available, true,
  `The real staging provider must be reachable before inference (reason=${status.reason ?? "none"}, detail=${status.detail ?? "none"}).`);
assert.ok(typeof status.selected_model === "string" && status.selected_model.length > 0,
  "A real selected model must be reported by provider discovery.");

// Exactly one low-cost, non-scientific chat request. No private data is sent.
const prompt = "In two short sentences, explain the difference between validating a FASTA file and identifying an organism from sequence evidence. Do not provide numerical results.";
const chatResponse = await fetch(`${baseUrl}/api/assistant/chat`, {
  method: "POST",
  headers: {
    ...commonHeaders,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ message: prompt }),
  signal: timeout,
  redirect: "error"
});
assert.equal(chatResponse.status, 200,
  `Anonymous real chat must return HTTP 200 (received ${chatResponse.status}).`);
const chat = await readJson(chatResponse, "Anonymous assistant chat");
assert.equal(chat.generated, true, "The response must be marked as genuinely generated.");
assert.equal(chat.provider, "ninerouter", "The response must come through the configured 9Router adapter.");
assert.ok(typeof chat.model === "string" && chat.model.length > 0,
  "The real provider response must identify the model used.");
assert.ok(typeof chat.reply === "string" && chat.reply.trim().length >= 30,
  "The real provider must return a non-empty explanation.");
assert.ok(!/test double|fixture response|mock response/i.test(chat.reply),
  "A test fixture or mock response is not acceptable as live evidence.");
assert.ok(Array.isArray(chat.tool_activity), "The assistant must return its tool-activity field.");

console.log(JSON.stringify({
  result: "PASS",
  staging_url: baseUrl,
  anonymous: true,
  cookie_header_sent: false,
  project_context_sent: false,
  workspace_bootstrap_performed: false,
  provider: chat.provider,
  model: chat.model,
  generated: chat.generated,
  reply_characters: chat.reply.trim().length,
  tool_activity_count: chat.tool_activity.length,
  generated_at: chat.generated_at ?? null
}, null, 2));
