// M7 9Router provider adapter (remote OpenAI-compatible endpoint).
//
// The endpoint MUST be supplied by the operator through NINEROUTER_BASE_URL.
// There is no loopback/default endpoint anywhere in this adapter. The key,
// model and timeout also come from env only.
//
// Implemented, OpenAI-compatible endpoints:
//   GET  /v1/models            -> live model discovery
//   POST /v1/chat/completions  -> chat, chat_stream (SSE) and plan (JSON mode)
//
// Token usage is read from response.usage and never synthesized. Streaming
// usage is captured only if the provider includes a usage chunk; no quota is
// invented. Long-running jobs, artifact downloads and cancellation are not
// part of a chat-completions API and are reported as unsupported rather than
// faked. Completed in-memory job records are best-effort (D1 is durable).
//
// SAFETY: a fixed system guard forbids scientific measurements and citations.
// This provider is an orchestration / structured-reasoning aid only; all
// scientific values must come from validated tools and evidence records.

import {
  OPERATIONS, AVAILABILITY, DISCOVERY_MODE, JOB_STATUS, normalizeProviderError
} from "../common/contract.js";
import {
  asArray, asObject, failure, jobIdFrom, joinUrl, makeId, makeNow,
  normalizeCallArgs, normalizeTokenUsage, pick, requestJson, safeId, safeString
} from "../common/normalize.js";
import { ProviderHttpError } from "../common/retry.js";
import {
  zeroCostGate, zeroCostError, ZERO_COST_REASON, inferenceAllowed, requireInferenceAllowed, inferenceBlockedError,
  REQUIRED_MODEL as REQUIRED_AUTO_MODEL,
  ZERO_COST_POLICY_VALUE as ZERO_COST_POLICY_VALUE_STR
} from "./zero-cost.js";

const PROVIDER = "ninerouter";

export const SYSTEM_GUARD = Object.freeze(
  "You are an orchestration and structured-reasoning assistant. You MUST NOT generate, estimate or invent scientific measurements, numeric results, statistics, p-values, accession numbers, sequences, citations or references. Never present a factual scientific value unless it was supplied to you in the user message by a validated tool or evidence record. When asked for measurements or citations, state that they must come from executed tools and evidence records. Return only planning, routing, classification or structured-reasoning output."
);

const ROUTER_OPERATIONS = Object.freeze([
  OPERATIONS.HEALTH_CHECK,
  OPERATIONS.GET_CAPABILITIES,
  OPERATIONS.GET_LIMITS,
  OPERATIONS.GET_USAGE,
  OPERATIONS.CHAT,
  OPERATIONS.CHAT_STREAM,
  OPERATIONS.PLAN,
  OPERATIONS.SUBMIT_JOB,
  OPERATIONS.JOB_STATUS
]);

function timeoutMsFrom(env) {
  // NINEROUTER_TIMEOUT is expressed in seconds (matching the documented
  // AI_LLM_TIMEOUT_SECONDS convention). Values above 300 are treated as
  // milliseconds only when they exceed the seconds ceiling.
  let seconds = Number(env?.NINEROUTER_TIMEOUT);
  if (!Number.isFinite(seconds) || seconds <= 0) seconds = 20;
  if (seconds > 300) seconds = Math.round(seconds / 1000);
  return Math.min(Math.max(seconds, 1), 300) * 1000;
}

const MESSAGE_ROLES = Object.freeze(["system", "user", "assistant", "tool"]);
// Provider transport ceilings. Multi-round agent transcripts legitimately
// contain more messages than a small fixed chat window, so these bounds are
// set to accommodate real multi-tool tasks while still protecting the Worker.
const MAX_MESSAGES = 80;
const MAX_MESSAGE_CONTENT = 320000;
const MAX_TOOL_DEFINITIONS = 64;

// Extract a JSON object from model text that may be wrapped in markdown code
// fences or preceded by prose. Returns the parsed object or throws. No value
// is invented: only text already present in the model output is parsed.
function parseJsonObject(text) {
  const raw = String(text ?? "").trim();
  if (!raw) throw new SyntaxError("empty response body");
  // Fast path: pure JSON.
  try { return JSON.parse(raw); } catch { /* try fenced extraction below */ }
  // Fenced code block: ```json ... ``` or ``` ... ```
  const fence = raw.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence && fence[1]) {
    const candidate = fence[1].trim();
    try { return JSON.parse(candidate); } catch { /* fall through */ }
  }
  // Last resort: first balanced {...} object in the text.
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    const candidate = raw.slice(start, end + 1);
    try { return JSON.parse(candidate); } catch { /* fall through to throw */ }
  }
  throw new SyntaxError("no parseable JSON object in response");
}

// Server-controlled per-operation output-token bounds. Chat and streaming
// use NINEROUTER_MAX_TOKENS; structured PLAN uses NINEROUTER_PLAN_MAX_TOKENS.
// Neither value is request/browser-readable. Both are always sent, truncated
// to integers and clamped to [1, 32000]. No token usage is synthesized.
const DEFAULT_MAX_TOKENS = 2048;
const DEFAULT_PLAN_MAX_TOKENS = 4096;
const MAX_TOKENS_MIN = 1;
const MAX_TOKENS_MAX = 32000;

function boundedMaxTokens(raw, fallback) {
  let value = NaN;
  if (typeof raw === "number") value = raw;
  else if (typeof raw === "string" && raw.trim() !== "") value = Number(raw);
  if (!Number.isFinite(value)) value = fallback;
  value = Math.trunc(value);
  return Math.min(Math.max(value, MAX_TOKENS_MIN), MAX_TOKENS_MAX);
}

function maxTokensFrom(env) {
  return boundedMaxTokens(env?.NINEROUTER_MAX_TOKENS, DEFAULT_MAX_TOKENS);
}

function planMaxTokensFrom(env) {
  return boundedMaxTokens(env?.NINEROUTER_PLAN_MAX_TOKENS, DEFAULT_PLAN_MAX_TOKENS);
}

function badRequest(code, message) {
  return new ProviderHttpError({ status: 400, code, message, retryable: false });
}

function normalizeToolCalls(raw) {
  return asArray(raw).map((item, index) => {
    const source = asObject(item);
    const fn = asObject(source.function);
    return {
      id: safeString(source.id, 200),
      type: safeString(source.type, 40) || "function",
      index: Number.isInteger(source.index) ? source.index : index,
      function: {
        name: safeString(fn.name, 200),
        arguments: safeString(fn.arguments, 12000)
      }
    };
  }).filter((call) => call.function.name);
}

// Accumulate OpenAI streaming tool-call deltas. Fragments arrive keyed by the
// `index` field; nothing is invented when a provider omits an id or name.
export function accumulateToolCall(target, delta) {
  const source = asObject(delta);
  const index = Number.isInteger(source.index) ? source.index : target.size;
  const entry = target.get(index) ?? {
    id: "", type: "function", index, function: { name: "", arguments: "" }
  };
  if (source.id) entry.id = safeString(source.id, 200);
  if (source.type) entry.type = safeString(source.type, 40);
  const fn = asObject(source.function);
  if (fn.name) entry.function.name = safeString(fn.name, 200);
  if (fn.arguments) entry.function.arguments = safeString(entry.function.arguments + fn.arguments, 12000);
  target.set(index, entry);
  return entry;
}

/**
 * Parse an upstream SSE response into normalized events. Handles partial
 * lines, `[DONE]`, malformed JSON, upstream error frames and client aborts.
 * The caller owns response.body and MUST close the reader (the generator does
 * this in its finally block) and call the request cleanup when finished.
 */
export async function* parseChatStream(response, signal) {
  const reader = response?.body?.getReader?.();
  if (!reader) {
    throw new ProviderHttpError({
      status: Number(response?.status) || 0,
      code: "stream_unavailable",
      message: "Provider stream is unavailable.",
      retryable: false
    });
  }
  const decoder = new TextDecoder();
  let buffer = "";
  const toEvent = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith("data:")) return null; // comments / event / id frames
    const data = line.slice(5).trim();
    if (!data) return null;
    if (data === "[DONE]") return { __done: true, raw: "[DONE]" };
    let parsed;
    try { parsed = JSON.parse(data); } catch { return { __invalid: true }; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { __invalid: true };
    if (parsed.error) {
      const detail = asObject(parsed.error);
      return {
        __error: {
          code: safeString(detail.code ?? detail.type ?? "provider_stream_error", 120),
          message: safeString(detail.message ?? "Provider stream error.", 200)
        }
      };
    }
    return { ...parsed, raw: data };
  };
  try {
    for (;;) {
      if (signal?.aborted) {
        const error = new Error("Provider request aborted.");
        error.name = "AbortError";
        throw error;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const event = toEvent(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        if (event) yield event;
      }
    }
    if (buffer.trim()) {
      const event = toEvent(buffer);
      if (event) yield event;
    }
  } finally {
    try { await reader.cancel(); } catch { /* stream already closed */ }
  }
}

export function createAdapter(env = {}, deps = {}) {
  const enabled = env?.NINEROUTER_ENABLED === "true";
  // Prefer the staging-only private Workers VPC binding when present. A VPC
  // binding without its explicit private base URL stays unconfigured; it must
  // never fall back to a potentially stale/public endpoint through that route.
  const hasVpcBinding = typeof env?.NINEROUTER_VPC?.fetch === "function";
  const baseUrl = safeString(
    hasVpcBinding ? env?.NINEROUTER_VPC_BASE_URL : env?.NINEROUTER_BASE_URL
  ).trim();
  const apiKey = safeString(env?.NINEROUTER_API_KEY).trim(); // secret
  const configuredModel = safeString(env?.NINEROUTER_MODEL).trim();
  const configured = Boolean(baseUrl && apiKey);
  // Strict zero-cost routing gate. The gate is NEVER precomputed once and
  // cached; it is re-evaluated from CURRENT SERVER-ONLY env on EVERY call
  // (construction-time `env` plus any server-supplied `ctx.env`, never any
  // request field). All model discovery and inference are blocked before any
  // network call unless currently satisfied. There is no paid fallback.
  const envSource = env && typeof env === "object" ? env : {};

  function serverEnv(ctx) {
    // If a CURRENT server env is supplied per call, it REPLACES the
    // construction-time snapshot entirely (no merging that could preserve a
    // stale `true`). Otherwise fall back to the construction-time env.
    if (ctx && typeof ctx === "object" && ctx.env && typeof ctx.env === "object") return { ...ctx.env };
    return { ...envSource };
  }

  // Fresh check on every call. No captured `zeroCost` snapshot.
  function zeroCostSatisfied(ctx) {
    return inferenceAllowed(serverEnv(ctx)).satisfied;
  }

  // Redaction-only env. `Authorization` always sends the construction-time
  // `apiKey`; include it for verbatim secret redaction even when `ctx.env`
  // REPLACES construction env (and omits NINEROUTER_API_KEY). Does NOT alter
  // Authorization, zero-cost gating, enabled/configured, routing, or responses;
  // this value is used ONLY to scrub emitted diagnostics, never logged/stored.
  function redactEnv(ctx) {
    return { ...serverEnv(ctx), NINEROUTER_API_KEY: apiKey };
  }

  // Fail closed BEFORE any network call. No paid fallback; paid inference
  // requires explicit server-only paid-authorized mode.
  function requireZeroCost(ctx) {
    if (!zeroCostSatisfied(ctx)) throw zeroCostError();
  }
  const defaultTimeout = timeoutMsFrom(env);
  // Server-only output-token bound; never readable from a request/browser.
  const defaultMaxTokens = maxTokensFrom(env);
  // PLAN uses its own bounded allowance for reasoning plus final JSON.
  const defaultPlanMaxTokens = planMaxTokensFrom(env);
  const discoveredModels = [];
  const completed = new Map();
  const counters = { input_tokens: 0, output_tokens: 0, total_tokens: 0, requests: 0 };

  // The operator-supplied base URL already carries the /v1 prefix in staging.
  // Normalise it once so appending an endpoint can never double the prefix.
  function apiUrl(path) {
    const root = baseUrl.replace(/\/+$/, "");
    const hasVersion = /(?:^|\/)v1$/.test(root);
    return joinUrl(hasVersion ? root : `${root}/v1`, path);
  }

  function availability(ctx) {
    if (!enabled) return AVAILABILITY.DISABLED;
    if (!configured) return AVAILABILITY.UNAVAILABLE;
    // Zero-cost not established: honest not-available, never optimistic UNKNOWN.
    if (!zeroCostSatisfied(ctx)) return AVAILABILITY.UNAVAILABLE;
    return AVAILABILITY.UNKNOWN;
  }

  function fetcher(ctx) {
    if (typeof ctx?.fetch === "function") return ctx.fetch;
    if (typeof deps.fetch === "function") return deps.fetch;
    const currentEnv = serverEnv(ctx);
    const vpc = currentEnv.NINEROUTER_VPC;
    // Bind the method to its Cloudflare VPC binding object; its receiver is
    // part of the runtime contract. Local/test fetch injection keeps priority.
    if (typeof vpc?.fetch === "function") return vpc.fetch.bind(vpc);
    return globalThis.fetch;
  }

  async function call(method, path, body, ctx = {}, extra = {}) {
    // Central choke point: blocked before any network call when zero-cost
    // routing is not established. No retry, no fallback, no fetch. Re-checked
    // on every call against current server env; never a captured snapshot.
    requireZeroCost(ctx);
    // Re-check `enabled` fresh on every call too (not just construction).
    if (serverEnv(ctx).NINEROUTER_ENABLED !== "true") {
      throw new ProviderHttpError({ status: 0, code: "provider_unavailable", message: "ninerouter is not enabled.", retryable: false });
    }
    const headers = { Authorization: `Bearer ${apiKey}`, Accept: "application/json" };
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const opts = {
      timeoutMs: Number(ctx?.timeoutMs) > 0 ? Number(ctx.timeoutMs) : defaultTimeout,
      signal: ctx?.signal ?? null,
      attempts: extra.attempts ?? 3,
      sleep: ctx?.sleep ?? null,
      // Server-side env for verbatim secret redaction in safe diagnostics only;
      // never emitted in provider responses or errors.
      env: redactEnv(ctx)
    };
    if (extra.parse) opts.parse = extra.parse;
    return requestJson(PROVIDER, fetcher(ctx), apiUrl(path), { method, headers, body: payload }, opts);
  }

  function unwrap(result) {
    const body = asObject(result?.body);
    if (body.error && !body.choices) {
      const detail = asObject(body.error);
      throw new ProviderHttpError({
        status: Number(result?.response?.status) || 502,
        code: safeString(detail.code ?? detail.type ?? body.error, 120) || "provider_error",
        message: "ninerouter returned an error object",
        retryable: false
      });
    }
    return body;
  }

  function normalizeModel(raw) {
    const item = asObject(raw);
    const id = safeString(item.id, 300);
    return {
      id,
      name: safeString(item.name, 300) || id,
      version: safeString(item.version, 100),
      description: safeString(item.description, 1000),
      input_types: asArray(item.input_types).map((type) => safeString(type, 100)),
      output_types: asArray(item.output_types).map((type) => safeString(type, 100)),
      parameters: asObject(item.parameters ?? {}),
      available: Boolean(id),
      executable: Boolean(id && enabled && configured),
      source: "ninerouter:/v1/models",
      discovery_mode: DISCOVERY_MODE.LIVE
    };
  }

  async function models(ctx) {
    // Model discovery is a provider request; blocked before any network call
    // when zero-cost routing is not established.
    requireZeroCost(ctx);
    const body = unwrap(await call("GET", "models", undefined, ctx));
    const list = asArray(body.data ?? body.models ?? body).map(normalizeModel).filter((item) => item.id);
    discoveredModels.length = 0;
    discoveredModels.push(...list.map((item) => item.id));
    return list;
  }

  function selectedModel(request, ctx) {
    // Strict zero-cost defense-in-depth: model selection is server-owned. A
    // request-supplied `model` field is NEVER trusted; the outgoing model is
    // always exactly `auto`. `request` is accepted only for signature
    // compatibility and is ignored. Server-owned value is re-derived from
    // current server env, never from request data.
    void request;
    void ctx;
    void configuredModel;
    void discoveredModels;
    return REQUIRED_AUTO_MODEL;
  }

  // Accept either the legacy {message, system} shape used by /api/providers/chat
  // or an explicit OpenAI-style messages array (bounded and role-checked).
  function normalizeMessageContent(value, role) {
    if (typeof value === "string") {
      if (value.length > MAX_MESSAGE_CONTENT) throw badRequest("invalid_message_content", "Message content must be text within the size limit.");
      return safeString(value, MAX_MESSAGE_CONTENT);
    }
    if (role !== "user" || !Array.isArray(value) || value.length < 1 || value.length > 5) {
      throw badRequest("invalid_message_content", "Only bounded user text and image content parts are supported.");
    }
    const parts = [];
    let imageCount = 0;
    let imageBytes = 0;
    for (const rawPart of value) {
      const part = asObject(rawPart);
      if (part.type === "text") {
        if (Object.keys(part).some((key) => !["type", "text"].includes(key))
            || typeof part.text !== "string" || part.text.length > MAX_MESSAGE_CONTENT) {
          throw badRequest("invalid_message_content", "A multimodal text part is invalid or too large.");
        }
        parts.push({ type: "text", text: safeString(part.text, MAX_MESSAGE_CONTENT) });
        continue;
      }
      if (part.type !== "image_url" || Object.keys(part).some((key) => !["type", "image_url"].includes(key))) {
        throw badRequest("invalid_message_content", "Unsupported multimodal content part.");
      }
      const image = asObject(part.image_url);
      const url = safeString(image.url, 3.6 * 1024 * 1024);
      const detail = image.detail === undefined ? "auto" : safeString(image.detail, 10);
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
      if (Object.keys(image).some((key) => !["url", "detail"].includes(key))
          || !match || !["auto", "low", "high"].includes(detail) || match[2].length % 4 !== 0) {
        throw badRequest("invalid_image_content", "Image parts must use valid base64 data URLs.");
      }
      let decoded;
      try { decoded = atob(match[2]); } catch {
        throw badRequest("invalid_image_content", "An image part contains invalid base64 data.");
      }
      const mime = match[1];
      const byte = (index) => decoded.charCodeAt(index);
      const starts = (values) => values.every((item, index) => byte(index) === item);
      const validSignature = mime === "image/png" ? starts([137, 80, 78, 71, 13, 10, 26, 10])
        : mime === "image/jpeg" ? starts([255, 216, 255])
        : mime === "image/gif" ? (match[2].startsWith("R0lGODdh") || match[2].startsWith("R0lGODlh"))
        : mime === "image/webp" ? decoded.length >= 12 && decoded.slice(0, 4) === "RIFF" && decoded.slice(8, 12) === "WEBP"
        : false;
      if (!validSignature || decoded.length < 12 || decoded.length > 2.5 * 1024 * 1024) {
        throw badRequest("invalid_image_content", "An image part does not match a supported image signature or size.");
      }
      imageCount += 1;
      imageBytes += decoded.length;
      if (imageCount > 4 || imageBytes > 6 * 1024 * 1024) {
        throw badRequest("image_limit_exceeded", "A user message may contain at most four images and 6 MB total image data.");
      }
      parts.push({ type: "image_url", image_url: { url, detail } });
    }
    if (imageCount < 1) throw badRequest("invalid_message_content", "Multimodal content must include an image.");
    return parts;
  }

  function normalizeMessages(request) {
    const source = asObject(request);
    const list = [{ role: "system", content: SYSTEM_GUARD }];
    const extraSystem = safeString(source.system, 4000);
    if (extraSystem) list.push({ role: "system", content: extraSystem });
    const provided = asArray(source.messages);
    if (provided.length) {
      if (provided.length > MAX_MESSAGES) {
        throw badRequest("messages_limit", "At most " + MAX_MESSAGES + " messages are accepted.");
      }
      for (const raw of provided) {
        const item = asObject(raw);
        const role = safeString(item.role, 40);
        if (!MESSAGE_ROLES.includes(role)) throw badRequest("invalid_message_role", "Unsupported message role.");
        const normalized = { role, content: normalizeMessageContent(item.content, role) };
        if (role === "assistant" && item.tool_calls !== undefined) {
          if (!Array.isArray(item.tool_calls)) throw badRequest("invalid_tool_calls", "tool_calls must be an array.");
          normalized.tool_calls = normalizeToolCalls(item.tool_calls);
        }
        if (role === "tool" && item.tool_call_id !== undefined) {
          normalized.tool_call_id = safeString(item.tool_call_id, 200);
        }
        list.push(normalized);
      }
    } else {
      list.push({ role: "user", content: safeString(source.message, 8000) });
    }
    return list;
  }

  function normalizeTools(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_TOOL_DEFINITIONS) {
      throw badRequest("invalid_tools", `tools must be an array of at most ${MAX_TOOL_DEFINITIONS} definitions.`);
    }
    return value.map((raw) => {
      const item = asObject(raw);
      const fn = asObject(item.function);
      const name = safeString(fn.name, 200);
      if (safeString(item.type, 40) !== "function" || !name) {
        throw badRequest("invalid_tools", "Each tool must be a function definition with a name.");
      }
      const parameters = fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters)
        ? fn.parameters : { type: "object", properties: {} };
      return { type: "function", function: { name, description: safeString(fn.description, 2000), parameters } };
    });
  }

  function normalizeToolChoice(value) {
    if (value === undefined) return undefined;
    if (typeof value === "string" && ["auto", "none", "required"].includes(value)) return value;
    const item = asObject(value);
    const name = safeString(asObject(item.function).name, 200);
    if (safeString(item.type, 40) === "function" && name) return { type: "function", function: { name } };
    throw badRequest("invalid_tool_choice", "tool_choice must be auto, none, required or a named function.");
  }

  function buildChatBody(request, { stream = false, jsonMode = false, plan = false, ctx } = {}) {
    // Fail closed before constructing any inference payload. Re-checked on
    // every call against current server env; never a captured snapshot.
    requireZeroCost(ctx);
    const model = selectedModel(request, ctx);
    if (!model) throw badRequest("model_required", "No model configured or discovered.");
    const body = { model, messages: normalizeMessages(request) };
    const tools = normalizeTools(request.tools);
    if (tools.length) body.tools = tools;
    const toolChoice = normalizeToolChoice(request.tool_choice);
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
    if (jsonMode) body.response_format = { type: "json_object" };
    // Explicit flag in BOTH directions: 9Router may default to SSE when the
    // field is absent, which breaks JSON-expecting callers. Never omit it.
    body.stream = stream === true;
    // Server-controlled bounded output-token limit. PLAN has its own larger
    // allowance; neither cap can be read from the request or browser.
    body.max_tokens = plan === true ? defaultPlanMaxTokens : defaultMaxTokens;
    return { body, model };
  }

  function normalizeCompletion(data, fallbackModel) {
    const choice = asObject(asArray(data.choices)[0]);
    const message = asObject(choice.message);
    return {
      text: safeString(message.content, 20_000),
      tool_calls: normalizeToolCalls(message.tool_calls),
      finish_reason: safeString(choice.finish_reason, 80) || null,
      refusal_present: typeof message.refusal === "string" && message.refusal.trim().length > 0,
      usage: recordUsage(data, fallbackModel),
      model: safeString(data.model, 300) || fallbackModel
    };
  }

  function result(request, jobId, status, output = {}, extra = {}) {
    return {
      provider: PROVIDER,
      provider_job_id: safeString(jobId, 200) || makeId(extra.ctx, "router"),
      status,
      submitted_at: extra.submitted_at ?? null,
      output,
      ...(extra.error ? { error: extra.error } : {})
    };
  }

  function recordUsage(data, model) {
    const usage = normalizeTokenUsage(data.usage, data.model ?? model);
    if (!usage) return undefined;
    for (const key of ["input_tokens", "output_tokens", "total_tokens"]) {
      if (Number.isFinite(usage[key])) counters[key] += usage[key];
    }
    counters.requests += 1;
    return usage;
  }

  // Defensive JSON-expecting response handling. Even with stream:false an
  // upstream may answer with text/event-stream; parse genuine data frames into
  // text/tool calls/usage instead of failing or inventing a reply.
  async function jsonCompletion(response, model) {
    let data;
    try { data = await response.json(); }
    catch {
      throw new ProviderHttpError({
        status: Number(response?.status) || 0,
        code: "invalid_json",
        message: "ninerouter returned an invalid JSON body",
        retryable: false
      });
    }
    return normalizeCompletion(unwrap({ body: data, response }), model);
  }

  async function sseCompletion(response, ctx, model, cleanup) {
    const session = streamSession(response, cleanup, ctx, model);
    try {
      for await (const event of session.events()) {
        // streamSession accumulates text, tool deltas, finish_reason and any
        // usage chunk; no extra data is inferred from malformed frames.
        if (event.kind === "error") break;
      }
    } finally {
      if (typeof session.cleanup === "function") session.cleanup();
    }
    const out = session.summary();
    return {
      text: out.text,
      tool_calls: out.tool_calls,
      finish_reason: out.finish_reason,
      usage: out.usage,
      model: out.model ?? model,
      delivery: "sse_fallback"
    };
  }

  // Non-streaming chat used by the assistant tool loop and JSON-mode plan
  // steps. Errors are thrown so callers can fail closed with a typed response
  // instead of a fabricated text.
  async function chat(request = {}, ctx = {}) {
    requireZeroCost(ctx);
    const { body, model } = buildChatBody(request, {
      jsonMode: request.json_schema !== undefined,
      plan: request.operation === OPERATIONS.PLAN,
      ctx
    });
    // Keep the response body unparsed until we know whether it is JSON or SSE.
    // The deadline from call() stays active until cleanup() in the finally.
    const { response, cleanup } = await call("POST", "chat/completions", body, ctx, {
      attempts: 2, parse: "stream"
    });
    try {
      const contentType = String(response?.headers?.get?.("Content-Type") ?? "");
      if (/text\/event-stream/i.test(contentType)) return await sseCompletion(response, ctx, model, () => {});
      return await jsonCompletion(response, model);
    } finally {
      cleanup();
    }
  }

  // A live stream session. events() yields every parsed upstream event as soon
  // as it arrives; summary() exposes accumulated tool-call deltas,
  // finish_reason and usage after iteration. Frames are never held back for
  // delayed delivery: callers relay them while iterating.
  function streamSession(response, cleanup, ctx = {}, fallbackModel = null) {
    const state = {
      toolDeltas: new Map(),
      text: "",
      finish_reason: null,
      usage: undefined,
      model: fallbackModel,
      saw_done: false,
      malformed_frames: 0
    };

    async function* events() {
      for await (const event of parseChatStream(response, ctx?.signal ?? null)) {
        if (event.__done) {
          state.saw_done = true;
          yield { kind: "done" };
          continue;
        }
        if (event.__invalid) {
          state.malformed_frames += 1;
          yield { kind: "invalid" };
          continue;
        }
        if (event.__error) {
          throw new ProviderHttpError({
            status: 502, code: event.__error.code, message: "Provider stream error.", retryable: false
          });
        }
        const choice = asArray(event.choices)[0];
        const delta = choice ? asObject(choice.delta) : {};
        const fragments = asArray(delta.tool_calls);
        const text = typeof delta.content === "string" ? delta.content.slice(0, 20_000) : null;
        if (text) state.text += text;
        for (const fragment of fragments) accumulateToolCall(state.toolDeltas, asObject(fragment));
        if (choice?.finish_reason) state.finish_reason = safeString(choice.finish_reason, 80);
        if (event.usage) {
          state.usage = normalizeTokenUsage(event.usage, event.model ?? state.model);
          if (state.usage) {
            for (const key of ["input_tokens", "output_tokens", "total_tokens"]) {
              if (Number.isFinite(state.usage[key])) counters[key] += state.usage[key];
            }
          }
        }
        if (event.model) state.model = safeString(event.model, 300);
        yield {
          kind: "chunk",
          raw: event.raw,
          text,
          has_tool_delta: fragments.length > 0,
          finish_reason: state.finish_reason,
          model: state.model,
          usage: state.usage
        };
      }
    }

    return {
      response,
      cleanup,
      events,
      summary() {
        return {
          text: state.text,
          tool_calls: [...state.toolDeltas.values()].filter((call) => call.function.name),
          finish_reason: state.finish_reason,
          usage: state.usage,
          model: state.model ?? null,
          saw_done: state.saw_done,
          malformed_frames: state.malformed_frames
        };
      }
    };
  }

  async function openChatStream(request = {}, ctx = {}) {
    requireZeroCost(ctx);
    const { body, model } = buildChatBody(request, { stream: true, ctx });
    const { response, cleanup } = await call("POST", "chat/completions", body, ctx, { parse: "stream", attempts: 2 });
    counters.requests += 1;
    return streamSession(response, cleanup, ctx, model);
  }

  function iterateChatStream(response, ctx = {}) {
    requireZeroCost(ctx);
    return streamSession(response, () => {}, ctx).events();
  }

  // Legacy buffered reader kept for submitJob/consumeChatStream callers.
  async function readChatStream(response, ctx = {}) {
    requireZeroCost(ctx);
    const session = streamSession(response, () => {}, ctx);
    const frames = [];
    for await (const event of session.events()) {
      if (event.kind === "chunk" && typeof event.raw === "string" && frames.length < 20_000) frames.push(event.raw);
      else if (event.kind === "done" && frames.length < 20_000) frames.push("[DONE]");
    }
    return { ...session.summary(), frames };
  }

  async function streamChat(request = {}, ctx = {}) {
    requireZeroCost(ctx);
    const session = await openChatStream(request, ctx);
    try {
      const frames = [];
      for await (const event of session.events()) {
        if (event.kind === "chunk" && typeof event.raw === "string" && frames.length < 20_000) frames.push(event.raw);
        else if (event.kind === "done" && frames.length < 20_000) frames.push("[DONE]");
      }
      const out = session.summary();
      return {
        text: out.text,
        structured: undefined,
        usage: out.usage,
        finish_reason: out.finish_reason,
        tool_calls: out.tool_calls,
        model: out.model,
        frames
      };
    } finally {
      session.cleanup();
    }
  }

  const adapter = {
    id: () => PROVIDER,

    // Configuration/status accessors deliberately expose no key and no URL.
    config() {
      // Re-evaluate fresh from current server-only env; no captured snapshot.
      const zeroCost = zeroCostGate(envSource);
      return {
        provider: PROVIDER,
        enabled,
        configured,
        selected_model: REQUIRED_AUTO_MODEL,
        model_count: discoveredModels.length,
        source: "environment",
        // Honest zero-cost posture; no secret value is exposed. Inference is
        // blocked unless `zero_cost.satisfied` is true.
        zero_cost: {
          satisfied: zeroCost.satisfied,
          reason: zeroCost.satisfied ? null : ZERO_COST_REASON,
          required_model: REQUIRED_AUTO_MODEL,
          policy: zeroCost.checks.zero_cost_policy ? ZERO_COST_POLICY_VALUE_STR : null,
          checks: { ...zeroCost.checks }
        }
      };
    },

    async status(ctx = {}) {
      const base = adapter.config();
      if (!enabled || !configured) {
        return { ...base, reachable: false, reason: enabled ? "missing_configuration" : "feature_flag_disabled" };
      }
      // Zero-cost routing not established: honest, blocked, zero network calls.
      if (!zeroCostSatisfied(ctx)) {
        return { ...base, reachable: false, reason: ZERO_COST_REASON, available: false };
      }
      try {
        const health = await adapter.healthCheck(ctx);
        return {
          ...base,
          reachable: Boolean(health.ok),
          reason: health.ok ? "ok" : (safeString(health.reason, 120) || "provider_unavailable"),
          model_count: Math.max(base.model_count, Number(health.model_count) || 0)
        };
      } catch {
        return { ...base, reachable: false, reason: "provider_unavailable" };
      }
    },

    models(ctx = {}) { return models(ctx); },

    chat(request = {}, ctx = {}) { return chat(request, ctx); },

    // Live stream session: iterate session.events() to receive each upstream
    // event immediately; session.summary() holds the accumulated tool calls,
    // finish_reason and usage after iteration. cleanup() is mandatory.
    openChatStream(request = {}, ctx = {}) { return openChatStream(request, ctx); },

    // Async iterable over an already-open upstream SSE response.
    streamEvents(response, ctx = {}) { return iterateChatStream(response, ctx); },

    // Legacy shape: raw upstream SSE Response plus deadline cleanup.
    async streamChatResponse(request = {}, ctx = {}) {
      requireZeroCost(ctx);
      const session = await openChatStream(request, ctx);
      return { response: session.response, cleanup: session.cleanup, model: session.summary().model };
    },

    consumeChatStream(response, ctx = {}) { return readChatStream(response, ctx); },

    async healthCheck(ctx = {}) {
      if (!enabled) return { provider: PROVIDER, ok: false, status: AVAILABILITY.DISABLED, reason: "feature_flag_disabled", at: makeNow(ctx) };
      if (!configured) return { provider: PROVIDER, ok: false, status: AVAILABILITY.UNAVAILABLE, reason: "missing_configuration", at: makeNow(ctx) };
      // Zero-cost routing not established: honest block, zero network calls.
      if (!zeroCostSatisfied(ctx)) {
        return { provider: PROVIDER, ok: false, status: AVAILABILITY.UNAVAILABLE, reason: ZERO_COST_REASON, at: makeNow(ctx) };
      }
      try {
        const list = await models(ctx);
        const status = list.length ? AVAILABILITY.AVAILABLE : AVAILABILITY.DEGRADED;
        return {
          provider: PROVIDER, ok: status === AVAILABILITY.AVAILABLE, status,
          model_count: list.length, selected_model: selectedModel({}, ctx), at: makeNow(ctx)
        };
      } catch (error) {
        return { provider: PROVIDER, ok: false, status: AVAILABILITY.UNAVAILABLE, error: normalizeProviderError(PROVIDER, error, { at: makeNow(ctx), env: redactEnv(ctx) }), at: makeNow(ctx) };
      }
    },

    async getCapabilities(ctx = {}) {
      const at = makeNow(ctx);
      const empty = { provider: PROVIDER, availability: availability(ctx), operations: [], tools: [], discovery_mode: DISCOVERY_MODE.UNAVAILABLE, at };
      if (!enabled || !configured) return empty;
      // Model discovery is blocked before any network call when zero-cost
      // routing is not established; advertise nothing, honestly. Re-checked
      // on every call; no stale cached `available`.
      if (!zeroCostSatisfied(ctx)) return { ...empty, availability: AVAILABILITY.UNAVAILABLE, reason: ZERO_COST_REASON };
      let tools = [];
      let live = false;
      try {
        tools = await models(ctx);
        live = tools.length > 0;
      } catch { /* no live catalog: advertise nothing */ }
      return {
        provider: PROVIDER,
        availability: live ? AVAILABILITY.AVAILABLE : AVAILABILITY.DEGRADED,
        operations: [...ROUTER_OPERATIONS],
        tools,
        discovery_mode: live ? DISCOVERY_MODE.LIVE : DISCOVERY_MODE.UNAVAILABLE,
        source: "ninerouter:/v1/models",
        at
      };
    },

    async getLimits(ctx = {}) {
      return {
        provider: PROVIDER,
        units: {
          requests: { total: null, used: counters.requests, remaining: null, unknown: true },
          tokens: { total: null, used: counters.total_tokens, remaining: null, unknown: true }
        },
        unknown: true,
        availability: availability(),
        source: "not_documented",
        discovery_mode: DISCOVERY_MODE.UNAVAILABLE,
        at: makeNow(ctx)
      };
    },

    validateRequest(operation, request = {}) {
      const normalized = pick(asObject(request), [
        "operation", "message", "system", "messages", "tools", "tool_choice",
        "conversation_id", "model", "json_schema", "inputs", "params",
        "job_id", "provider_job_id"
      ]);
      normalized.operation = safeString(operation ?? normalized.operation, 80);
      normalized.message = safeString(normalized.message, 8000);
      normalized.model = safeString(normalized.model, 300);
      const bad = (error) => ({ valid: false, error, normalized });
      for (const field of ["job_id", "provider_job_id"]) {
        if (normalized[field] !== undefined) {
          const id = safeId(normalized[field], { max: 200 });
          if (!id) return { valid: false, error: `malformed_${field}`, normalized };
          normalized[field] = id;
        }
      }
      if (!ROUTER_OPERATIONS.includes(normalized.operation)) return bad("operation_not_supported");
      if ([OPERATIONS.CHAT, OPERATIONS.CHAT_STREAM, OPERATIONS.PLAN, OPERATIONS.SUBMIT_JOB].includes(normalized.operation)
          && !normalized.message && !Array.isArray(normalized.messages)) return bad("message_required");
      if (normalized.operation === OPERATIONS.JOB_STATUS && !jobIdFrom(normalized)) return bad("job_id_required");
      if (normalized.json_schema !== undefined && typeof normalized.json_schema !== "object") return bad("json_schema_must_be_object");
      if (normalized.messages !== undefined) {
        try { normalizeMessages(normalized); }
        catch (error) { return bad(safeString(error?.code, 120) || "invalid_messages"); }
      }
      return { valid: true, error: null, normalized };
    },

    async submitJob(request = {}, ctx = {}) {
      const submittedAt = makeNow(ctx);
      // Strict zero-cost routing: blocked before any network call. Typed
      // failure result; nothing is contacted and nothing is generated.
      // Re-checked on every call against current server env (ctx.env allowed).
      if (!zeroCostSatisfied(ctx)) {
        return result(request, null, "failed", {}, {
          submitted_at: submittedAt,
          ctx,
          error: { provider: PROVIDER, code: ZERO_COST_REASON, message: zeroCostError().message, status: 0, retryable: false, at: submittedAt }
        });
      }
      const operation = safeString(request?.operation, 80) || OPERATIONS.CHAT;
      const checked = adapter.validateRequest(operation, request);
      if (!checked.valid) {
        return result(request, null, "failed", {}, {
          submitted_at: submittedAt,
          ctx,
          error: { provider: PROVIDER, code: "validation_error", message: checked.error, status: 400, retryable: false, at: submittedAt }
        });
      }
      const payload = checked.normalized;
      // Server-owned model only; request `model` is never trusted.
      const model = selectedModel(payload, ctx);
      if (!model) {
        return result(payload, null, "failed", {}, {
          submitted_at: submittedAt,
          ctx,
          error: { provider: PROVIDER, code: "model_required", message: "No model configured or discovered.", status: 400, retryable: false, at: submittedAt }
        });
      }
      const isPlan = payload.operation === OPERATIONS.PLAN;
      let output = null;
      try {
        const isStream = payload.operation === OPERATIONS.CHAT_STREAM;
        if (isStream) {
          output = await streamChat(payload, ctx);
        } else {
          output = await chat(payload, ctx);
          if (isPlan) {
            // A successful HTTP/provider envelope is not a successful plan.
            // Empty content (including a refusal or a completion with no
            // content delta) must be a typed malformed-output failure, never
            // an empty "succeeded" structured response.
            if (typeof output?.text !== "string" || !output.text.trim()) {
              throw new SyntaxError("empty response body");
            }
            // Models sometimes return prose/fences despite JSON mode. Parse
            // only the actual completion; never recover fields or invent a plan.
            output.structured = parseJsonObject(output.text);
          }
        }
        const jobId = makeId(ctx, "router");
        const finalResult = result(payload, jobId, JOB_STATUS.SUCCEEDED, output, { submitted_at: submittedAt, ctx });
        completed.set(jobId, finalResult);
        return finalResult;
      } catch (error) {
        const normalized = normalizeProviderError(PROVIDER, error, { at: submittedAt, env: redactEnv(ctx) });
        if (isPlan && output && (error instanceof SyntaxError
            || /no parseable json object|empty response body/i.test(safeString(error?.message, 160)))) {
          const finish = safeString(output.finish_reason, 80).toLowerCase();
          const finishReason = ["stop", "length", "tool_calls", "content_filter", "function_call"].includes(finish)
            ? finish : "other";
          const usage = output.usage && typeof output.usage === "object" ? output.usage : {};
          normalized.code = "invalid_structured_output";
          normalized.status = 502;
          normalized.retryable = false;
          normalized.message = "ninerouter returned a completion that was not a parseable structured plan.";
          normalized.structured_output = {
            finish_reason: finishReason,
            text_length: typeof output.text === "string" ? output.text.length : 0,
            tool_calls_count: Array.isArray(output.tool_calls) ? output.tool_calls.length : 0,
            output_tokens: Number.isFinite(usage.output_tokens) ? usage.output_tokens : null,
            total_tokens: Number.isFinite(usage.total_tokens) ? usage.total_tokens : null,
            refusal_present: output.refusal_present === true
          };
        }
        return result(payload, null, "failed", {}, { submitted_at: submittedAt, ctx, error: normalized });
      }
    },

    async getJobStatus(request = {}, ctx = {}) {
      const args = normalizeCallArgs(request, ctx);
      ctx = args.ctx;
      const jobId = jobIdFrom(args.request);
      const known = completed.get(jobId);
      if (known) return { provider: PROVIDER, provider_job_id: jobId, status: known.status, output: known.output, at: makeNow(ctx) };
      return { provider: PROVIDER, provider_job_id: jobId || null, status: JOB_STATUS.UNKNOWN, reason: "not_durable", at: makeNow(ctx) };
    },

    async cancelJob(request = {}, ctx = {}) {
      const args = normalizeCallArgs(request, ctx);
      return { provider: PROVIDER, provider_job_id: jobIdFrom(args.request) || null, ok: false, reason: "not_supported", at: makeNow(args.ctx) };
    },

    async getArtifacts(request = {}, ctx = {}) {
      const args = normalizeCallArgs(request, ctx);
      return { provider: PROVIDER, provider_job_id: jobIdFrom(args.request) || null, artifacts: [], ok: false, reason: "not_supported", at: makeNow(args.ctx) };
    },

    // Web search providers connected to the router (GET /v1/models/web, POST
    // /v1/search). Returns no results when none is connected or answers.
    async webSearch({ query, limit = 6 } = {}, ctx = {}) {
      const none = { provider: null, results: [] };
      if (!enabled || !configured || !zeroCostSatisfied(ctx)) return none;
      let ids;
      try {
        const { body } = await call("GET", "models/web", undefined, ctx, { attempts: 1 });
        ids = asArray(asObject(body).data).filter((item) => asObject(item).kind === "webSearch")
          .map((item) => safeString(item.id, 100).replace(/\/search$/, "")).filter((id) => id && !/xquik/i.test(id));
      } catch { return none; }
      for (const model of ids.slice(0, 3)) {
        try {
          const { body } = await call("POST", "search", { model, query, max_results: limit }, ctx, { attempts: 1 });
          const results = asArray(asObject(body).results).map(asObject)
            .filter((item) => /^https?:\/\//i.test(item.url ?? "")).slice(0, limit)
            .map((item) => ({ title: safeString(item.title, 200) || item.url, url: safeString(item.url, 2000), snippet: safeString(item.snippet, 400) }));
          if (results.length) return { provider: model, results };
        } catch { /* the next connected provider may answer */ }
      }
      return none;
    },

    async getUsage(request = {}, ctx = {}) {
      const args = normalizeCallArgs(request, ctx);
      return {
        provider: PROVIDER,
        ok: true,
        usage: { ...counters },
        source: "response.usage",
        unknown_totals: true,
        provider_job_id: jobIdFrom(args.request) || null,
        at: makeNow(args.ctx)
      };
    }
  };

  return adapter;
}

export const createNinerouterAdapter = createAdapter;
export default createAdapter;
