// Shared contract for external scientific service adapters.
//
// Every adapter:
//   - has a stable service id, fixed HTTPS base URL and fixed tool ids;
//   - never accepts a user-supplied URL (no SSRF surface);
//   - validates inputs before any network call;
//   - accepts an injected fetch for deterministic tests;
//   - enforces a timeout, bounded retries for transient failures and a
//     response-size ceiling;
//   - returns a typed result with provenance and an honest error on failure.
//
// Nothing in this module invents scientific values. It transports and
// normalizes genuine responses from documented public APIs.

export const EXTERNAL_TRANSPORT_VERSION = "1.0.0";

// Workers send no User-Agent by default and some public services (AlphaFold
// DB) answer such requests with HTTP 403.
export const EXTERNAL_USER_AGENT = "SmartBioinformaticsToolkit/1.0";

export class ExternalServiceError extends Error {
  constructor({ service, tool, code, message, status = null, retryable = false, upstreamCode = null }) {
    super(message || "External service request failed.");
    this.name = "ExternalServiceError";
    this.service = service;
    this.tool = tool;
    this.code = code || "external_service_error";
    this.status = status;
    this.retryable = retryable === true;
    this.upstreamCode = upstreamCode;
  }
}

export function safeString(value, max = 500) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, max);
}

// Provider text can carry search-highlight markup; keep the words only.
export function plainText(value, max = 500) {
  return safeString(typeof value === "string" ? value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ") : "", max);
}

export function resolveFetcher(env, deps = {}) {
  if (typeof deps.fetch === "function") return deps.fetch;
  if (typeof env?.FETCH_IMPL === "function") return env.FETCH_IMPL;
  return globalThis.fetch;
}

export function timeoutFrom(env) {
  return clampInt(env?.EXTERNAL_HTTP_TIMEOUT_MS, { fallback: 15000, min: 1000, max: 30000 });
}

export function nowIso(now = () => new Date()) {
  try {
    const value = typeof now === "function" ? now() : new Date();
    return new Date(value).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

export function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

// Combine an optional caller AbortSignal with an adapter timeout. The timer is
// always cleared so a Worker request never keeps a dangling timer.
function combineSignals(callerSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(callerSignal?.reason ?? new Error("aborted"));
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason ?? new Error("aborted"));
    else callerSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("timeout"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener("abort", onAbort);
    },
    timedOut: () => timedOut
  };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function retryAfterMs(response) {
  const raw = response?.headers?.get?.("Retry-After");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 5000);
  return null;
}

/**
 * Perform a bounded JSON or text request against a fixed service URL.
 * Retries only transient failures (HTTP 429/5xx and network errors). Never
 * retries authentication/authorization failures or malformed input.
 */
export async function requestExternal({
  service, tool, fetcher, url, method = "GET", headers = {}, body = null,
  timeoutMs = 15000, attempts = 2, signal = null, responseType = "json", maxBytes = 2_000_000,
  retryDelayMs = 250, sleepFn = sleep, allowEmpty = false
}) {
  if (typeof fetcher !== "function") {
    throw new ExternalServiceError({
      service, tool, code: "transport_unavailable", message: "No HTTP transport is available.", retryable: false
    });
  }
  const totalAttempts = Math.max(1, Math.min(Number(attempts) || 1, 3));
  let lastError = null;

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    const combined = combineSignals(signal, timeoutMs);
    try {
      if (signal?.aborted) {
        throw new ExternalServiceError({
          service, tool, code: "request_aborted", message: "The request was cancelled.", retryable: false
        });
      }
      const response = await fetcher(url, {
        method,
        headers: { Accept: "application/json", "User-Agent": EXTERNAL_USER_AGENT, ...headers },
        body: body ?? undefined,
        signal: combined.signal
      });
      const status = Number(response?.status) || 0;
      if (status === 429) {
        lastError = new ExternalServiceError({
          service, tool, code: "rate_limited", status,
          message: `${service} rate limit reached (HTTP 429). Retry later.`, retryable: true
        });
        if (attempt < totalAttempts) {
          const delay = retryAfterMs(response) ?? retryDelayMs * attempt;
          combined.cleanup();
          await sleepFn(delay, signal);
          continue;
        }
        throw lastError;
      }
      if (status === 401 || status === 403) {
        throw new ExternalServiceError({
          service, tool, code: "auth_failed", status,
          message: `${service} rejected the request credentials (HTTP ${status}).`, retryable: false
        });
      }
      if (status === 404 || status === 410) {
        throw new ExternalServiceError({
          service, tool, code: "not_found", status,
          message: `${service} reported that the requested record was not found (HTTP ${status}).`, retryable: false
        });
      }
      if (status >= 500 || status === 408) {
        lastError = new ExternalServiceError({
          service, tool, code: "provider_error", status,
          message: `${service} returned HTTP ${status}.`, retryable: true
        });
        if (attempt < totalAttempts) {
          combined.cleanup();
          await sleepFn(retryDelayMs * attempt, signal);
          continue;
        }
        throw lastError;
      }
      if (status < 200 || status >= 300) {
        throw new ExternalServiceError({
          service, tool, code: "provider_http_error", status,
          message: `${service} returned HTTP ${status}.`, retryable: false
        });
      }

      const text = await responseText(response, maxBytes);
      if (responseType === "text") {
        return { text, status, url };
      }
      // HTTP 204 is how some search services report zero matches.
      if (allowEmpty && status === 204) return { data: {}, status, url };
      if (!text.trim()) {
        throw new ExternalServiceError({
          service, tool, code: "malformed_response", status,
          message: `${service} returned an empty response body.`, retryable: false
        });
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new ExternalServiceError({
          service, tool, code: "malformed_response", status,
          message: `${service} returned a body that is not valid JSON.`, retryable: false
        });
      }
      if (!data || typeof data !== "object") {
        throw new ExternalServiceError({
          service, tool, code: "malformed_response", status,
          message: `${service} returned an unexpected JSON value.`, retryable: false
        });
      }
      return { data, status, url };
    } catch (error) {
      if (error instanceof ExternalServiceError) {
        if (error.code === "rate_limited" || error.code === "provider_error") {
          if (attempt < totalAttempts) { lastError = error; continue; }
        }
        throw error;
      }
      if (signal?.aborted) {
        throw new ExternalServiceError({
          service, tool, code: "request_aborted", message: "The request was cancelled.", retryable: false
        });
      }
      if (combined.timedOut() || error?.name === "AbortError" || error?.name === "TimeoutError") {
        lastError = new ExternalServiceError({
          service, tool, code: "timeout",
          message: `${service} did not respond within ${Math.round(timeoutMs / 1000)} seconds.`, retryable: true
        });
        if (attempt < totalAttempts) { await sleepFn(retryDelayMs * attempt, signal); continue; }
        throw lastError;
      }
      lastError = new ExternalServiceError({
        service, tool, code: "network_error",
        message: `${service} could not be reached (network error).`, retryable: true
      });
      if (attempt < totalAttempts) { await sleepFn(retryDelayMs * attempt, signal); continue; }
      throw lastError;
    } finally {
      combined.cleanup();
    }
  }
  throw lastError ?? new ExternalServiceError({
    service, tool, code: "external_service_error", message: `${service} request failed.`
  });
}

async function responseText(response, maxBytes) {
  // Prefer the Response.text() path (works with minimal test doubles). If the
  // response exceeds the ceiling, the caller receives a typed error instead of
  // a silently truncated scientific payload.
  const text = await response.text();
  if (typeof text !== "string") return "";
  if (text.length > maxBytes) {
    // Character count is an upper bound on UTF-8 bytes for ASCII payloads and
    // a conservative guard for multi-byte content.
    const error = new ExternalServiceError({
      service: "external", tool: "response",
      code: "response_too_large", status: Number(response?.status) || 0,
      message: `The external response exceeded the ${maxBytes} character transport ceiling.`
    });
    error.tooLarge = true;
    throw error;
  }
  return text;
}

export function clampInt(value, { fallback, min, max }) {
  const number = typeof value === "number" ? value : Number.parseInt(value, 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

export function assertInput(condition, { service, tool, code = "invalid_arguments", message }) {
  if (!condition) throw new ExternalServiceError({ service, tool, code, message: message || "Invalid input." });
}
