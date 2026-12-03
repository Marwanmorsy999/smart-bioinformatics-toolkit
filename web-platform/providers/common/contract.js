// M7 common provider contract.
//
// Pure ES module. No framework, no network, no secrets. This file is the
// stable seam every adapter conforms to; provider-specific wire formats are
// normalized by the adapters before anything enters the platform.
//
// An adapter is produced by `createAdapter(env)` and returns an object whose
// methods are listed in ADAPTER_METHODS. `env` supplies secrets and flags
// (never hardcoded). `ctx` is a per-call bag: { fetch, signal, now, idFactory }.

export const PROVIDER_IDS = Object.freeze(["galaxy", "smartsbio", "ninerouter"]);

export const OPERATIONS = Object.freeze({
  HEALTH_CHECK: "health_check",
  GET_CAPABILITIES: "get_capabilities",
  GET_LIMITS: "get_limits",
  CHAT: "chat",
  CHAT_STREAM: "chat_stream",
  PLAN: "plan",
  SUBMIT_JOB: "submit_job",
  JOB_STATUS: "job_status",
  CANCEL_JOB: "cancel_job",
  GET_ARTIFACTS: "get_artifacts",
  DOWNLOAD_ARTIFACT: "download_artifact",
  GET_USAGE: "get_usage",
  DISCOVER_WORKFLOWS: "discover_workflows",
  INVOKE_WORKFLOW: "invoke_workflow"
});

export const JOB_STATUS = Object.freeze({
  QUEUED: "queued",
  RUNNING: "running",
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  CANCELLED: "cancelled",
  UNKNOWN: "unknown"
});

export const AVAILABILITY = Object.freeze({
  AVAILABLE: "available",
  DEGRADED: "degraded",
  UNAVAILABLE: "unavailable",
  DISABLED: "disabled",
  UNKNOWN: "unknown"
});

export const DISCOVERY_MODE = Object.freeze({
  LIVE: "live",
  FIXTURE: "fixture",
  UNAVAILABLE: "unavailable"
});

export const EXECUTION_MODE = Object.freeze({ REAL: "real", MOCK: "mock" });

export const ADAPTER_METHODS = Object.freeze([
  "id",
  "healthCheck",
  "getCapabilities",
  "getLimits",
  "validateRequest",
  "submitJob",
  "getJobStatus",
  "cancelJob",
  "getArtifacts",
  "getUsage"
]);

// Bounded redaction shared by adapters and diagnostics. Configured secret
// values are removed verbatim; key/token/secret patterns, URLs and query
// strings are masked. Never returns a raw provider body.
export function redactDiagnosticText(value, env = {}) {
  let text = String(value ?? "");
  for (const secret of [env?.GALAXY_API_KEY, env?.AI_API_KEY, env?.NINEROUTER_API_KEY,
    env?.SMARTSBIO_API_KEY, env?.X_AGENT_TOKEN, env?.API_KEY]) {
    if (typeof secret === "string" && secret.length >= 4) text = text.split(secret).join("[redacted]");
  }
  return text
    .replace(/\b(api[-_]?key|x-api-key|authorization|token|secret|password|passwd|credential)\b\s*[:=]\s*["']?[^\s,;"']+/gi, "$1=[redacted]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[url]")
    .replace(/[?&][^=\s]+=[^\s&]+/g, "[query]");
}

// Prefer Galaxy's own human-readable error fields. The result is capped and
// redacted before it can be attached to an error or persisted anywhere.
export function sanitizeUpstreamExcerpt(body, env = {}, cap = 600) {
  let text = "";
  if (body && typeof body === "object") {
    const candidate = [body.err_msg, body.message, body.detail, body.error_description,
      body.error?.message, body.error?.detail]
      .find((value) => typeof value === "string" && value.trim());
    text = candidate ?? (typeof body.detail === "string" ? body.detail : JSON.stringify(body));
  } else if (typeof body === "string") text = body;
  if (!text) return "";
  return redactDiagnosticText(text, env).slice(0, Math.max(1, Math.min(Number(cap) || 600, 600)));
}

// Minimal safe upstream diagnostic, captured before error normalization.
// Allowlisted keys only; every value is bounded, control-stripped, HTML-tag
// stripped and redacted. Never carries raw HTML, secrets, Authorization,
// cookies, API keys, private prompts or credential-bearing URLs. `code` /
// `retryable` semantics are unaffected; absent diagnostic => no key.
export const DIAGNOSTIC_KEYS = Object.freeze([
  "cf-error-type", "cf-error-origin", "cf-ray", "content-type", "cloudflare_1xxx"
]);

const DIAGNOSTIC_VALUE_CAP = 200;

// B1: mask credential-bearing URLs in ANY scheme and scheme-less userinfo,
// while preserving non-credential values (e.g. plain `cf-error-origin`/`cf-ray`).
// `scheme://user:pass@host`, `scheme://user@host`, `user:pass@host`, `userinfo@host`.
const URL_USERINFO_SCHEME = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>@/]+(?::[^\s"'<>@/]*)?@[^\s"'<>]+/g;
const URL_USERINFO_SCHEMELESS = /\b[a-zA-Z0-9][a-zA-Z0-9._~-]*(?::[^\s"'<>@/]+)?@[a-zA-Z0-9._~-]+(?::[0-9]+)?(?:\/[^\s"'<>]*)?/g;

function maskUrlCredentials(text) {
  return text
    .replace(URL_USERINFO_SCHEME, "[url]")
    .replace(URL_USERINFO_SCHEMELESS, "[url]");
}

// B2: mask Authorization material inside diagnostic values, not just `key=value`.
// `Authorization`, `Bearer <token>`, `Basic <token>`.
function maskAuthMaterial(text) {
  return text
    .replace(/\bauthorization\b\s*[:=]?\s*(?:Bearer\s+|Basic\s+)?\S+/gi, "Authorization [redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/=]+/gi, "Bearer [redacted]")
    .replace(/\bBasic\s+[A-Za-z0-9\-._~+/=]+/gi, "Basic [redacted]");
}

export function sanitizeDiagnosticValue(value, env = {}, cap = DIAGNOSTIC_VALUE_CAP) {
  try {
    let text = String(value ?? "");
    text = text.replace(/[\u0000-\u001f\u007f]+/g, " "); // no control/CR/LF
    text = text.replace(/<!--[\s\S]*?-->/g, " "); // no HTML comments
    text = text.replace(/<[^>]*>/g, " "); // no raw HTML markup
    text = text.replace(/&(?:lt|#0*60|#x0*3c);/gi, " "); // entity-encoded <
    text = text.replace(/&(?:gt|#0*62|#x0*3e);/gi, " "); // entity-encoded >
    text = text.replace(/[<>]/g, " "); // no stray angle brackets
    text = maskUrlCredentials(text); // B1: no raw URL credentials, any scheme
    text = maskAuthMaterial(text); // B2: no Authorization/Bearer/Basic material
    text = redactDiagnosticText(text, env); // secrets, key/token patterns, URLs, query strings
    text = text.replace(/\s+/g, " ").trim();
    return text.slice(0, Math.max(1, Math.min(Number(cap) || DIAGNOSTIC_VALUE_CAP, DIAGNOSTIC_VALUE_CAP)));
  } catch {
    return ""; // diagnostic reads/sanitization must never throw
  }
}

export function sanitizeDiagnostic(diagnostic, env = {}) {
  try {
    if (!diagnostic || typeof diagnostic !== "object" || Array.isArray(diagnostic)) return null;
    const out = {};
    for (const key of DIAGNOSTIC_KEYS) {
      const raw = diagnostic[key];
      if (raw === undefined || raw === null || raw === "") continue;
      if (key === "cloudflare_1xxx") {
        // Only a sanitized Cloudflare 1xxx code (`cloudflare_1xxx`); never free text.
        const value = String(raw).trim();
        if (!/^cloudflare_1\d{3}$/.test(value)) continue;
        out[key] = value;
        continue;
      }
      const value = sanitizeDiagnosticValue(raw, env);
      if (value) out[key] = value;
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null; // diagnostic reads/sanitization must never throw
  }
}

// A normalized error. Never leak provider raw bodies/secrets to callers;
// only the bounded, sanitized `upstream_excerpt` and safe `diagnostic` are
// allowlisted out.
export function normalizeProviderError(provider, error, meta = {}) {
  const reason = error?.message ?? (typeof error === "string" ? error : "unknown error");
  const status = Number(error?.status ?? error?.response?.status ?? meta.status ?? 0) || 0;
  const normalized = {
    provider,
    code: String(error?.code ?? meta.code ?? ("http_" + (status || "0"))),
    message: String(reason).slice(0, 500),
    status,
    retryable: Boolean(error?.retryable ?? (status === 408 || status === 429 || status >= 500)),
    at: meta.at ?? null
  };
  if (error?.upstream_excerpt) {
    normalized.upstream_excerpt = redactDiagnosticText(error.upstream_excerpt, meta.env).slice(0, 600);
  }
  // Re-sanitize at the outward seam; verbatim env-secret redaction applies.
  const diagnostic = sanitizeDiagnostic(error?.diagnostic ?? null, meta.env);
  if (diagnostic) normalized.diagnostic = diagnostic;
  return normalized;
}

export function makeResult(provider, ok, extra = {}) {
  return { provider, ok: Boolean(ok), ...extra };
}

// Structural conformance check used by unit tests and the registry at startup.
export function assertAdapter(adapter) {
  const errors = [];
  if (!adapter || typeof adapter !== "object") return { valid: false, errors: ["adapter must be an object"] };
  for (const name of ADAPTER_METHODS) {
    if (typeof adapter[name] !== "function") errors.push(`missing method: ${name}`);
  }
  return { valid: errors.length === 0, errors };
}

// The registry uses this to decide whether a tool may be advertised as
// executable. Unavailable or non-executable tools must never be advertised.
export function executableTools(capabilities) {
  const tools = capabilities?.tools;
  if (!Array.isArray(tools)) return [];
  return tools.filter((tool) => tool && tool.available === true && tool.executable === true);
}

export function isOperationSupported(capabilities, operation) {
  const operations = capabilities?.operations;
  return Array.isArray(operations) && operations.includes(operation);
}

// Minimal in-memory storage used by the governor in tests. In production a
// D1-backed implementation with the same load/save interface is injected.
export function createMemoryStorage(initial = {}) {
  let state = JSON.parse(JSON.stringify(initial));
  return {
    async load() {
      return JSON.parse(JSON.stringify(state));
    },
    async save(next) {
      state = JSON.parse(JSON.stringify(next));
      return state;
    }
  };
}

export const EMPTY_STATE = Object.freeze({
  version: 1,
  totals: {},      // { provider: { unit: number|null } }  null == unknown (never invent)
  used: {},        // { provider: { unit: number } } aggregate, reporting only
  usedByCategory: {}, // { provider: { unit: { category: number } } } enforcement
  reserved: {},    // { provider: { unit: number } }
  reservations: {},// { reservationId: { provider, unit, amount, category, at } }
  emergency: {},   // { provider: { stopped, reason, at } }
  usage: {},       // provider-reported counters, opaque but normalized
  alerts: []
});
