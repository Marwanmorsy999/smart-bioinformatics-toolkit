// M7.21 model interaction seam. Every call goes through the EXISTING provider
// architecture: the ninerouter adapter, registry, governor and rate limiter.
// There is no second provider registry, no new HTTP implementation and no
// canned/fake response in production code.
//
// The provider is selected from server config only. A browser cannot choose a
// provider, model, system instruction, schema or tool list. A labelled offline
// test double can be injected by tests through `deps.adapterFactory`; it is
// reported as such in every payload and is never used by the default factory.

import {
  getDb, nowIso, safeString
} from "../ai/_lib.js";
import {
  getRegistry, requireEnabled, getGovernor, rateLimit, writeAudit
} from "../providers/_lib.js";
import { OPERATIONS, redactDiagnosticText } from "../../../providers/common/contract.js";
// Strict zero-cost routing gate; server-only env, never request data.
import {
  zeroCostGate, inferenceAllowed, INFERENCE_BLOCKED_REASON,
  inferenceBlockedError, ZERO_COST_REASON
} from "../../../providers/ninerouter/zero-cost.js";
import {
  PROVIDER_ID, UNAVAILABLE_REASON, UNAVAILABLE_TYPE, UNAVAILABLE_NOTICE,
  ASSISTANT_SYSTEM_INSTRUCTION
} from "./index.js";
import {
  ORCHESTRATION_JSON_SCHEMA, TEST_DOUBLE_LABEL
} from "./_orchestration-contract.js";

export { PROVIDER_ID, UNAVAILABLE_REASON, UNAVAILABLE_TYPE, UNAVAILABLE_NOTICE, TEST_DOUBLE_LABEL };

export const ORCHESTRATION_RATE_LIMIT = 30;
export const ORCHESTRATION_RATE_WINDOW_MS = 60 * 1000;
// PLAN requests are bounded to at most five minutes. A ten-minute grace period
// safely identifies abandoned planning reservations without expiring active calls.
export const ORCHESTRATION_PLAN_RESERVATION_MAX_AGE_MS = 10 * 60 * 1000;

// A short orchestration-specific addition to the existing system instruction.
// The long epistemic/consent policy stays in ASSISTANT_SYSTEM_INSTRUCTION and
// is reused verbatim instead of being duplicated here.
const ORCHESTRATION_SYSTEM_INSTRUCTION = `${ASSISTANT_SYSTEM_INSTRUCTION}

ORCHESTRATION OUTPUT (M7.21)
- Return only the allowlisted structured fields requested by the JSON schema. No prose outside the JSON object.
- Follow the exact field names and types in the example schema. In every proposed_steps item, data_required MUST be one string; do not use an object or array for it.
- Every array-valued schema field MUST be a JSON array, including clarifying_questions, dataset_observations, proposed_steps, required_inputs, tool_recommendations, limitations, expected_outputs and sources_evidence. Use [] when empty; never replace an array with an object or a single item object.
- Include every top-level key from the schema. For any collection with no applicable items, return an empty array [] rather than omitting it or returning null.
- Every sources_evidence item MUST contain exactly two keys: ref (a string copied verbatim from an id in the supplied project/dataset/run context) and note (a short string). Do not put tools here. Put each tool in tool_recommendations as exactly {tool_id, why}; never include params or purpose there. Do not use source_key, evidence_description, key or assertion as field names.
- Keep each dataset_observations and expected_outputs string at or below 400 characters; keep clarifying_questions, required_inputs and limitations at or below 500 characters.
- status MUST be exactly proposed, incomplete, or blocked. Use incomplete when uncertain. It is descriptive only and never grants approval or readiness.
- The supplied context comes from owner-scoped platform APIs and is metadata only, not a measurement. Do not infer values, statistics, accessions or results from it.
- Every proposed step must use an advertised tool id and only declared parameters. If data is missing, say so; never invent a value.
- A taxa-association question cannot be answered by sequence identification. Do not propose BLAST/taxonomy tools for it.
- For stored-result or microbiome questions only, cover within-sample (alpha) diversity, Bray-Curtis between-sample distances, PCoA axes and their reported variance, missing metadata, supported observations versus hypotheses, and what cannot yet be concluded. For other questions, explain only the evidence and limitations relevant to that domain; do not introduce unrelated microbiome metrics. Name appropriate next analyses and say why each recommended real tool fits.
- Copy supplied numeric values verbatim. Do not compute ranges, percentages, differences, p-values or any summary that was not supplied.
- You may only propose. You cannot approve, consent, submit or execute anything. Never claim that a step ran or that a result exists.`;

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Mirrors classifyError() in functions/api/assistant/index.js. Only the
// classification and a fixed, safe message leave this module; provider text is
// never echoed to a caller (or logged).
export function classifyOrchestrationError(error) {
  const status = Number(error?.status) || 0;
  const code = safeString(error?.code ?? error?.reason, 120).toLowerCase();
  const message = safeString(error?.message, 200).toLowerCase();
  const name = safeString(error?.name, 80);
  if (/auth|unauthor|api_key|invalid_token|credential|forbidden/.test(code)
      || status === 401 || status === 403) {
    return {
      reason: "auth_failed", code: "auth_failed", type: "assistant_provider_auth_failed",
      status: 502, auth_ok: false,
      message: "The provider rejected the configured credentials. No response was generated."
    };
  }
  if (name === "AbortError" && error?.reason?.name !== "TimeoutError") {
    return {
      reason: "request_aborted", code: "request_aborted", type: "assistant_provider_aborted",
      status: 504, auth_ok: null,
      message: "The request was stopped. No response was generated."
    };
  }
  if (name === "TimeoutError" || error?.reason?.name === "TimeoutError"
      || /timeout|timed_out/.test(code) || /timeout|timed out/.test(message)) {
    return {
      reason: "provider_timeout", code: "provider_timeout", type: "assistant_provider_timeout",
      status: 504, auth_ok: null,
      message: "The provider did not respond in time. No response was generated."
    };
  }
  if (code === ZERO_COST_REASON || code === INFERENCE_BLOCKED_REASON) {
    const blocked = inferenceBlockedError();
    return {
      reason: code, code, status: 503, auth_ok: null, type: UNAVAILABLE_TYPE,
      message: blocked.message
    };
  }
  if (code === "provider_unavailable" || code === "model_required" || code === UNAVAILABLE_REASON) {
    return {
      reason: code, code, status: 503, auth_ok: null, type: UNAVAILABLE_TYPE,
      message: "The provider is unavailable. No response was generated."
    };
  }
  if (code === "validation_error") {
    return {
      reason: "provider_validation_error", code: "provider_validation_error",
      type: "assistant_provider_error", status: 502, auth_ok: null,
      message: "The provider rejected the structured request. No response was generated."
    };
  }
  if (code === "invalid_structured_output") {
    return {
      reason: "invalid_structured_output", code: "invalid_structured_output",
      type: "assistant_model_output_invalid", status: 502, auth_ok: null,
      message: "The model returned a completion that was not a valid structured plan. No response was generated."
    };
  }
  return {
    reason: "connection_failed", code: "connection_failed", status: 502, auth_ok: null,
    type: UNAVAILABLE_TYPE,
    message: "The provider could not be reached. No response was generated."
  };
}

function providerFailureDiagnostics(error) {
  const rawCode = safeString(error?.code ?? error?.reason, 120).toLowerCase();
  const provider_error_code = /^[a-z0-9][a-z0-9_.:-]{0,79}$/.test(rawCode) ? rawCode : "unclassified";
  const rawStatus = Number(error?.status ?? error?.response?.status);
  const provider_http_status = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
    ? rawStatus : null;
  const message = safeString(error?.message, 200).toLowerCase();
  const malformedModelOutput = rawCode === "invalid_structured_output"
    || /no parseable json object|empty response body/.test(message);
  const completion = error?.structured_output && typeof error.structured_output === "object"
    ? error.structured_output : null;
  let provider_failure_class = "provider_error_unclassified";
  if (malformedModelOutput) provider_failure_class = "malformed_model_output";
  else if (rawCode === "invalid_json" || /invalid json body/.test(message)) provider_failure_class = "invalid_upstream_json";
  else if (provider_http_status !== null) provider_failure_class = "upstream_http_error";
  else if (/timeout|timed_out/.test(rawCode) || /timeout|timed out/.test(message)) provider_failure_class = "provider_timeout";
  else if (/fetch|network|socket|dns|connection/.test(message) || /network|socket|dns|connection/.test(rawCode)) provider_failure_class = "transport_error";
  const finish = safeString(completion?.finish_reason, 40);
  const finishReason = ["stop", "length", "tool_calls", "content_filter", "function_call", "other"].includes(finish)
    ? finish : null;
  const safeCount = (value) => Number.isInteger(value) && value >= 0 && value <= 100_000 ? value : null;
  return {
    provider_error_code,
    provider_http_status,
    provider_failure_class,
    provider_response_received: provider_http_status !== null || malformedModelOutput,
    ...(completion ? {
      provider_finish_reason: finishReason,
      provider_output_text_length: safeCount(completion.text_length),
      provider_tool_calls_count: safeCount(completion.tool_calls_count),
      provider_output_tokens: safeCount(completion.output_tokens),
      provider_total_tokens: safeCount(completion.total_tokens),
      provider_refusal_present: completion.refusal_present === true
    } : {})
  };
}

function unavailableError(override = {}) {
  return {
    reason: UNAVAILABLE_REASON, code: UNAVAILABLE_REASON, type: UNAVAILABLE_TYPE,
    status: 503, auth_ok: null,
    message: UNAVAILABLE_NOTICE,
    ...override
  };
}

// Accept the adapter's structured output first; fall back to parsing genuine
// JSON-mode text. A malformed/incomplete body is a typed validation error and
// never becomes a fabricated reply.
export function parseStructuredOutput(result) {
  const structured = result?.output?.structured;
  if (isPlainObject(structured)) {
    return { ok: true, raw: structured, source: "output.structured" };
  }
  const text = result?.output?.text;
  if (typeof text === "string" && text.trim()) {
    try {
      const parsed = JSON.parse(text);
      if (isPlainObject(parsed)) return { ok: true, raw: parsed, source: "output.text" };
    } catch { /* fall through to the typed failure below */ }
  }
  return {
    ok: false,
    error: {
      reason: "validation_error", code: "validation_error", type: "assistant_validation_error",
      status: 502, auth_ok: null,
      message: "The provider did not return a parseable structured object. No response was generated."
    }
  };
}

function reportedUsage(usage) {
  if (!isPlainObject(usage)) return null;
  const counters = {};
  for (const key of ["input_tokens", "output_tokens", "total_tokens"]) {
    if (Number.isFinite(usage[key])) counters[key] = usage[key];
  }
  return Object.keys(counters).length ? counters : null;
}

function timeoutMsFromEnv(env, { plan = false } = {}) {
  const configured = plan ? env?.NINEROUTER_PLAN_TIMEOUT : env?.NINEROUTER_TIMEOUT;
  let seconds = Number(configured);
  if (!Number.isFinite(seconds) || seconds <= 0) seconds = plan ? 120 : 20;
  if (seconds > 300) seconds = Math.round(seconds / 1000);
  return Math.min(Math.max(seconds, 1), 300) * 1000;
}

/**
 * @param {object} env Worker env. Secrets and flags are read here only.
 * @param {object} [deps] Test seams: adapterFactory, registry, governorFactory,
 *   rateLimiter, auditWriter, now. Production uses none of them.
 */
export function createOrchestrationModelClient(env = {}, deps = {}) {
  const providerId = PROVIDER_ID; // explicit, server-owned constant
  const registry = deps.registry ?? getRegistry(env, { fetch: env?.FETCH_IMPL });
  const adapterFactory = deps.adapterFactory ?? (() => registry.getProvider(providerId));
  const governorFactory = deps.governorFactory ?? (() => getGovernor(env));
  const rateLimiter = deps.rateLimiter ?? rateLimit;
  const auditWriter = deps.auditWriter ?? writeAudit;
  const now = typeof deps.now === "function" ? deps.now : () => nowIso();
  const adapter = deps.adapter ?? adapterFactory(env);
  const isTestDouble = adapter?.test_double === true;
  const doubleLabel = isTestDouble
    ? (safeString(adapter.label, 200) || TEST_DOUBLE_LABEL)
    : null;

  function mark(payload) {
    return isTestDouble
      ? { ...payload, test_double: true, label: doubleLabel }
      : { ...payload, test_double: false };
  }

  function config() {
    const raw = typeof adapter?.config === "function" ? adapter.config() : {};
    const flag = env?.NINEROUTER_ENABLED === "true";
    return {
      enabled: flag && raw?.enabled === true,
      configured: raw?.configured === true,
      selected_model: safeString(raw?.selected_model, 200) || null,
      // Preserve the strict zero-cost diagnostic separately, while matching
      // the adapter's server-only inference policy: verified zero-cost OR
      // explicit paid authorization. The model layer must not reject a mode
      // the adapter itself supports.
      zero_cost: zeroCostGate(env),
      inference: inferenceAllowed(env)
    };
  }

  // Best-effort telemetry. Deliberately excludes owner, project, dataset
  // filenames/bytes, session tokens, base URLs and raw provider bodies.
  async function recordTelemetry({ ok, reason, model, accepted, rejected, usage }) {
    try {
      const db = getDb(env);
      if (!db) return;
      const detail = {
        provider: providerId,
        model: safeString(model, 120) || null,
        outcome: ok ? "accepted" : "rejected",
        accepted: Number(accepted) || 0,
        rejected: Number(rejected) || 0,
        reason: ok ? null : safeString(reason, 80),
        usage: usage ?? null,
        source: isTestDouble ? doubleLabel : "provider.submitJob"
      };
      for (const [key, value] of Object.entries(detail)) {
        if (typeof value === "string") detail[key] = redactDiagnosticText(value, env).slice(0, 200);
      }
      await auditWriter(db, "orchestration_reason", "assistant_orchestration", detail);
    } catch { /* telemetry must never change a response */ }
  }

  async function status() {
    const cfg = config();
    const base = {
      available: false,
      reason: UNAVAILABLE_REASON,
      enabled: cfg.enabled,
      configured: cfg.configured,
      provider: providerId,
      generated: false,
      type: UNAVAILABLE_TYPE,
      notice: UNAVAILABLE_NOTICE,
      selected_model: null,
      generated_at: now()
    };
    // No discovery call while disabled or unconfigured: zero outbound traffic.
    if (!cfg.enabled || !cfg.configured) {
      return mark({ ...base, detail: cfg.enabled ? "missing_configuration" : "feature_flag_disabled" });
    }
    // Strict zero-cost routing: model discovery is blocked before any network
    // call when not established. Honest `zero_cost_unverified`, no fallback.
    if (!cfg.inference.satisfied) {
      return mark({
        ...base,
        reason: cfg.zero_cost.satisfied ? INFERENCE_BLOCKED_REASON : ZERO_COST_REASON,
        detail: cfg.zero_cost.satisfied ? INFERENCE_BLOCKED_REASON : ZERO_COST_REASON
      });
    }
    try {
      const list = await adapter.models({ fetch: env?.FETCH_IMPL, timeoutMs: timeoutMsFromEnv(env) });
      if (!Array.isArray(list) || !list.length) {
        return mark({ ...base, reason: "provider_unavailable", detail: "no_models_discovered" });
      }
      const model = cfg.selected_model ?? safeString(list[0]?.id, 200) ?? null;
      return mark({
        ...base, available: true, reason: null, type: null, selected_model: model,
        detail: "live_model_discovered", notice: "Generated phrasing is unverified; no scientific value is asserted."
      });
    } catch (caught) {
      const classified = classifyOrchestrationError(caught);
      return mark({
        ...base, reason: classified.reason, type: classified.type, auth_ok: classified.auth_ok,
        detail: "model_discovery_failed"
      });
    }
  }

  async function reason({ request, question, modelContextText, availableToolIds, contextSources }) {
    const cfg = config();
    const meta = mark({ provider: providerId, model: cfg.selected_model, generated_at: now() });
    if (!cfg.enabled || !cfg.configured) {
      const error = unavailableError({
        detail: cfg.enabled ? "Provider credentials or base URL are not configured." : "The provider feature flag is disabled."
      });
      await recordTelemetry({ ok: false, reason: error.reason, model: null, accepted: 0, rejected: 0, usage: null });
      return { ok: false, disabled: true, error, meta };
    }

    // Match the adapter's inference authorization policy. Paid mode is still
    // server-only and explicit; absence of both allowed modes fails closed.
    if (!cfg.inference.satisfied) {
      const blocked = inferenceBlockedError();
      const blockedReason = cfg.zero_cost.satisfied ? INFERENCE_BLOCKED_REASON : ZERO_COST_REASON;
      const error = unavailableError({
        reason: blockedReason,
        code: blockedReason,
        message: blocked.message
      });
      await recordTelemetry({
        ok: false, reason: blockedReason, model: null, accepted: 0, rejected: 0, usage: null
      });
      return { ok: false, disabled: true, error, meta };
    }

    // Re-use the existing provider gate. A Response means "not enabled".
    const gate = requireEnabled(registry, providerId, request, env);
    if (gate) {
      const error = unavailableError({ reason: "provider_disabled", code: "feature_flag_disabled", status: 403 });
      return { ok: false, disabled: true, error, meta };
    }

    const limited = rateLimiter(request, "orchestration", ORCHESTRATION_RATE_LIMIT, ORCHESTRATION_RATE_WINDOW_MS);
    if (limited) {
      return {
        ok: false,
        error: {
          reason: "rate_limited", code: "rate_limited", type: "assistant_rate_limited",
          status: 429, auth_ok: null,
          message: "Too many orchestration requests. No response was generated."
        },
        meta
      };
    }

    // Budget gate: init/reserve failures fail closed BEFORE any model call.
    let governor;
    let reservation;
    try {
      governor = await governorFactory();
      await governor.initialize();
      const releasedStaleReservations = typeof governor.releaseStaleReservations === "function"
        ? await governor.releaseStaleReservations({
          provider: providerId,
          unit: "requests",
          category: "workflow_planning",
          operation: OPERATIONS.PLAN,
          maxAgeMs: ORCHESTRATION_PLAN_RESERVATION_MAX_AGE_MS
        })
        : [];
      if (releasedStaleReservations.length) {
        try {
          const db = getDb(env);
          if (db) {
            await auditWriter(db, "orchestration_stale_reservations_released", "assistant_orchestration", {
              provider: providerId,
              unit: "requests",
              category: "workflow_planning",
              operation: OPERATIONS.PLAN,
              released_count: releasedStaleReservations.length,
              age_threshold_ms: ORCHESTRATION_PLAN_RESERVATION_MAX_AGE_MS,
              oldest_age_ms: Math.max(...releasedStaleReservations.map((item) => Number(item.age_ms) || 0))
            }, undefined, now());
          }
        } catch { /* stale-hold cleanup is durable; advisory audit must not block planning */ }
      }
      reservation = await governor.reserve({
        provider: providerId,
        unit: "requests",
        amount: 1,
        category: "workflow_planning",
        operation: OPERATIONS.PLAN
      });
    } catch {
      return { ok: false, error: unavailableError({
        reason: "governor_unavailable", code: "governor_unavailable",
        message: "The provider budget could not be verified. No response was generated."
      }), meta };
    }
    if (!reservation?.ok) {
      const exhausted = reservation?.reason === "budget_exhausted";
      return {
        ok: false,
        error: unavailableError({
          reason: reservation?.reason ?? "reservation_failed",
          code: reservation?.reason ?? "reservation_failed",
          status: exhausted ? 429 : 503,
          message: exhausted
            ? "The orchestration request budget is exhausted. No response was generated."
            : "No provider budget is available. No response was generated."
        }),
        meta
      };
    }

    let result;
    try {
      result = await adapter.submitJob({
        operation: OPERATIONS.PLAN,
        message: [
          `Research question: ${question}`,
          "",
          "Owner-scoped server context (metadata only, not a measurement):",
          modelContextText,
          "",
          `Advertised tool ids (server allowlist): ${JSON.stringify(availableToolIds)}`,
          `Context sources (server APIs): ${JSON.stringify(contextSources)}`,
          "",
          "You MUST respond with ONLY a single valid JSON object. No markdown, no code fences, no prose.",
          "The JSON object MUST have exactly these top-level keys and no others:",
          JSON.stringify(Object.keys(ORCHESTRATION_JSON_SCHEMA.properties)),
          "Each proposed_steps item MUST have exactly these keys:",
          JSON.stringify(ORCHESTRATION_JSON_SCHEMA.properties.proposed_steps.items.required),
          "Each tool_recommendations item MUST have exactly these keys:",
          JSON.stringify(ORCHESTRATION_JSON_SCHEMA.properties.tool_recommendations.items.required),
          "Each sources_evidence item MUST have exactly these keys:",
          JSON.stringify(ORCHESTRATION_JSON_SCHEMA.properties.sources_evidence.items.required),
          "status MUST be one of: proposed, incomplete, blocked.",
          "For a stored-result question, explanation must address alpha diversity, Bray-Curtis distances, PCoA variance, missing metadata, supported observations versus hypotheses, and appropriate next analyses; copy numbers verbatim and derive none.",
          "Every tool_recommendations.why must say why that advertised tool is appropriate for this question; no tool may be claimed as executed.",
          "",
          "Example of the EXACT required JSON shape (values are illustrative only):",
          JSON.stringify({
            explanation: "string",
            clarifying_questions: ["string"],
            dataset_observations: ["string"],
            proposed_steps: [{
              tool_id: "sequence-stats.profile",
              rationale: "string",
              data_required: "string",
              params: {},
              expected_outputs: ["string"],
              scientific_assumptions: ["string"],
              missing_prerequisites: ["string"],
              limitations: ["string"]
            }],
            required_inputs: ["string"],
            tool_recommendations: [{ tool_id: "sequence-stats.profile", why: "string" }],
            limitations: ["string"],
            expected_outputs: ["string"],
            sources_evidence: [{ ref: "/api/assistant/context", note: "string" }],
            status: "incomplete"
          })
        ].join("\n"),
        system: ORCHESTRATION_SYSTEM_INSTRUCTION,
        json_schema: ORCHESTRATION_JSON_SCHEMA,
        available_tools: availableToolIds
      }, {
        fetch: env?.FETCH_IMPL,
        timeoutMs: timeoutMsFromEnv(env, { plan: true }),
        signal: request?.signal ?? null
      });
    } catch (caught) {
      try { await governor.release(reservation.reservation_id); } catch { /* best effort */ }
      const classified = classifyOrchestrationError(caught);
      const providerDiagnostics = providerFailureDiagnostics(caught);
      await recordTelemetry({ ok: false, reason: classified.reason, model: cfg.selected_model, accepted: 0, rejected: 1, usage: null });
      return { ok: false, error: classified, meta: { ...meta, ...providerDiagnostics } };
    }

    if (!result || result.status !== "succeeded" || result.error) {
      try { await governor.release(reservation.reservation_id); } catch { /* best effort */ }
      const providerError = result?.error ?? { code: "connection_failed" };
      const classified = classifyOrchestrationError(providerError);
      const providerDiagnostics = providerFailureDiagnostics(providerError);
      await recordTelemetry({ ok: false, reason: classified.reason, model: cfg.selected_model, accepted: 0, rejected: 1, usage: null });
      return { ok: false, error: classified, meta: { ...meta, ...providerDiagnostics } };
    }

    const parsed = parseStructuredOutput(result);
    if (!parsed.ok) {
      try { await governor.release(reservation.reservation_id); } catch { /* best effort */ }
      await recordTelemetry({ ok: false, reason: parsed.error.reason, model: cfg.selected_model, accepted: 0, rejected: 1, usage: null });
      return {
        ok: false,
        error: parsed.error,
        meta: {
          ...meta,
          provider_error_code: "structured_output_missing",
          provider_http_status: null,
          provider_failure_class: "structured_output_missing",
          provider_response_received: true
        }
      };
    }

    const usage = reportedUsage(result.output?.usage);
    try {
      await governor.consume(reservation.reservation_id, 1); // one genuinely issued request
      if (usage) await governor.recordUsage(providerId, usage); // provider-reported only
    } catch { /* accounting is advisory; the response already happened */ }

    const model = safeString(result.output?.model, 200) || cfg.selected_model;
    await recordTelemetry({
      ok: true, reason: null, model, accepted: 1, rejected: 0, usage
    });

    return {
      ok: true,
      raw: parsed.raw,
      meta: {
        ...meta,
        model,
        source: parsed.source,
        usage,
        usage_source: usage ? "response.usage" : "not_reported",
        evidence_status: "unverified"
      }
    };
  }

  return { id: () => providerId, status, reason, config };
}
