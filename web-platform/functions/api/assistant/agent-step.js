// POST /api/assistant/agent/step
//
// Runs one platform step of an agent plan whose input is the output of an
// earlier step, such as taxonomy verdicts from the BLAST hits NCBI returned.
// Only allowlisted platform tools run here; nothing is sent to an outside
// service and no model is involved. The browser calls this while it carries
// out a plan the researcher approved.

import { errorResponse, jsonResponse, rateLimit } from "../providers/_lib.js";
import { executeTool } from "./tools.js";
import { agentToolEvent } from "./index.js";
import { agentStepSummary } from "./_agent.js";

const MAX_BODY_CHARS = 96 * 1024;

// capability -> the platform tool it runs and the fields it accepts.
const STEPS = Object.freeze({
  taxonomy: { tool_id: "microbiome-16s.taxonomy", fields: ["tsv_text", "query_lengths", "filename"] }
});

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "POST") {
    return errorResponse("Method not allowed. Use POST.", 405, request, { Allow: "POST" });
  }
  let origin;
  try {
    origin = new URL(request.url).origin;
  } catch {
    return errorResponse("Invalid request URL.", 400, request);
  }
  if (request.headers.get("Origin") !== origin) {
    return errorResponse("A same-origin request is required.", 403, request);
  }
  const limited = rateLimit(request, "assistant-agent-step", 30, 10 * 60 * 1000);
  if (limited) return limited;

  const raw = await request.text();
  if (raw.length > MAX_BODY_CHARS) return errorResponse("Request body is too large.", 413, request);
  let payload;
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    return errorResponse("Request body must be valid JSON.", 400, request);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return errorResponse("Request body must be a JSON object.", 400, request);
  }
  const step = STEPS[payload.capability];
  if (!step || !Object.hasOwn(STEPS, payload.capability)) {
    return errorResponse("Unknown agent step.", 400, request);
  }
  const extra = Object.keys(payload).filter((key) => key !== "capability" && !step.fields.includes(key));
  if (extra.length) return errorResponse("Unsupported request field.", 400, request);

  const args = { tsv_text: payload.tsv_text, schema: "auto" };
  if (payload.query_lengths !== undefined) args.query_lengths = payload.query_lengths;
  if (typeof payload.filename === "string") args.filename = payload.filename.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);

  let result;
  try {
    const executor = typeof context.deps?.executeTool === "function" ? context.deps.executeTool : executeTool;
    result = await executor(step.tool_id, args, { env: env ?? {} });
  } catch {
    result = { ok: false, tool_id: step.tool_id, error: { code: "tool_execution_failed", message: "The tool did not complete." } };
  }
  const event = agentToolEvent(step.tool_id, result);
  return jsonResponse({
    ok: result?.ok === true,
    capability: payload.capability,
    event,
    summary: result?.ok === true ? agentStepSummary(payload.capability, result) : "",
    error: result?.ok === true ? null : (event.error?.message || "The step did not complete."),
    code: result?.ok === true ? null : (event.error?.code || "tool_execution_failed")
  }, result?.ok === true ? 200 : 422, request);
}
