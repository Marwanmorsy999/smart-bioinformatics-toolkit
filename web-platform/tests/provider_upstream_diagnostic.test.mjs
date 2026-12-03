// Targeted diagnostic hardening for provider HTTP errors (e.g. 9Router HTTP
// 530 / Cloudflare 1xxx). Minimal safe upstream diagnostic is captured BEFORE
// error normalization: allowlisted `cf-error-type`, `cf-error-origin`,
// `cf-ray`, `content-type`, sanitized Cloudflare `1xxx` code
// (`cloudflare_1xxx`). No secrets, Authorization, cookies, API keys, private
// prompts, raw HTML, or credential-bearing URLs. `code` semantics unchanged;
// retryable/retry behavior unchanged. No diagnostic when nothing safe exists.
import test from "node:test";
import assert from "node:assert/strict";

import { requestResponse, ProviderHttpError } from "../providers/common/retry.js";
import { normalizeProviderError, sanitizeDiagnosticValue } from "../providers/common/contract.js";
import { normalizeForApi } from "../functions/api/providers/_lib.js";

const SECRET = "ninerouter-test-secret-that-must-never-escape";

// Synthetic Cloudflare 530 page carrying a `Error 1xxx` line in raw HTML.
function cloudflare530(bodyExtra = "") {
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><title>530</title></head>` +
    `<body><h1>Error 1033</h1><p>Argo Tunnel error</p>${bodyExtra}</body></html>`,
    {
      status: 530,
      headers: {
        "Content-Type": "text/html; charset=UTF-8",
        "Server": "cloudflare",
        "cf-error-type": "1033",
        "cf-error-origin": "origin",
        "cf-ray": "8f01abcd1234ef56-IAD",
        // Deliberately hostile extras that must never surface:
        "Authorization": `Bearer ${SECRET}`,
        "Cookie": `session=${SECRET}`,
        "X-Api-Key": SECRET
      }
    }
  );
}

async function captureHttpError(response, opts = {}) {
  try {
    await requestResponse("ninerouter", async () => response, "https://router.example.invalid/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${SECRET}` }, body: "private prompt" },
      { attempts: 1, timeoutMs: 1000, ...opts });
  } catch (error) {
    return error;
  }
  throw new Error("expected requestResponse to reject");
}

test("synthetic Cloudflare 530 + Error 1xxx: safe diagnostic captured before error normalization", async () => {
  const error = await captureHttpError(cloudflare530(), { env: { NINEROUTER_API_KEY: SECRET } });

  assert.equal(error.status, 530);
  assert.equal(error.code, "cloudflare_1033", "existing code semantics preserved");
  assert.equal(error.retryable, true, "retryable behavior unchanged");

  const d = error.diagnostic;
  assert.ok(d, "diagnostic present");
  assert.equal(d["cf-error-type"], "1033");
  assert.equal(d["cf-error-origin"], "origin");
  assert.equal(d["cf-ray"], "8f01abcd1234ef56-IAD");
  assert.equal(d["content-type"], "text/html; charset=UTF-8");
  assert.equal(d.cloudflare_1xxx, "cloudflare_1033", "sanitized Cloudflare 1xxx code");
  // allowlisted keys only
  assert.deepEqual(Object.keys(d).sort(), ["cf-error-origin", "cf-error-type", "cf-ray", "cloudflare_1xxx", "content-type"]);
});

test("Cloudflare 1xxx code is recognized from raw HTML `Error 1xxx` when cf-error-type is absent", async () => {
  const response = new Response(`<html><body><h1>Error 1016: Origin DNS error</h1></body></html>`, {
    status: 530,
    headers: { "Content-Type": "text/html", "Server": "cloudflare", "cf-ray": "ray-1" }
  });
  const error = await captureHttpError(response);
  assert.equal(error.code, "cloudflare_1016");
  assert.equal(error.diagnostic.cloudflare_1xxx, "cloudflare_1016");
  assert.equal(error.diagnostic["cf-ray"], "ray-1");
  assert.equal(error.diagnostic["content-type"], "text/html");
});

test("diagnostic capture applies to other provider HTTP errors, not just 530", async () => {
  const response = new Response(JSON.stringify({ error: "bad_request" }), {
    status: 502,
    headers: { "Content-Type": "application/json", "cf-ray": "ray-2", "cf-error-type": "1033" }
  });
  const error = await captureHttpError(response);
  assert.equal(error.status, 502);
  assert.equal(error.diagnostic["content-type"], "application/json");
  assert.equal(error.diagnostic["cf-ray"], "ray-2");
  assert.equal(error.diagnostic.cloudflare_1xxx, "cloudflare_1033", "cloudflare_1xxx preserved on other statuses");
});

test("non-Cloudflare upstream error does not invent a Cloudflare 1xxx code", async () => {
  const response = new Response("<html><h1>Error 1033</h1></html>", {
    status: 530, headers: { "Content-Type": "text/html", "Server": "nginx" }
  });
  const error = await captureHttpError(response);
  assert.equal(error.code, "http_530", "existing code semantics preserved");
  assert.ok(!("cloudflare_1xxx" in (error.diagnostic ?? {})), "no invented cloudflare code");
  assert.equal(error.diagnostic["content-type"], "text/html");
});

test("raw HTML/secret redaction: no secrets, Authorization, cookies, API keys, raw HTML or credential-bearing URLs", async () => {
  const leakyBody =
    `api_key=${SECRET} authorization=Bearer ${SECRET} cookie=session=${SECRET} ` +
    `https://user:${SECRET}@host.example/path?key=${SECRET} ` +
    `<script>alert('${SECRET}')</script> ${SECRET}`;
  const response = cloudflare530(leakyBody);
  const error = await captureHttpError(response, { env: { NINEROUTER_API_KEY: SECRET, GALAXY_API_KEY: SECRET } });
  const normalized = normalizeProviderError("ninerouter", error, { env: { NINEROUTER_API_KEY: SECRET } });

  const blob = JSON.stringify({ diagnostic: normalized.diagnostic, upstream_excerpt: normalized.upstream_excerpt });
  assert.ok(!blob.includes(SECRET), "no secret anywhere");
  assert.ok(!blob.includes(`user:${SECRET}`), "no credential-bearing URL userinfo");
  assert.ok(!blob.includes(`Bearer ${SECRET}`), "no Authorization material");
  assert.ok(!blob.includes(`session=${SECRET}`), "no cookie material");
  // diagnostic itself carries no raw HTML
  const diagBlob = JSON.stringify(normalized.diagnostic ?? {});
  assert.ok(!/<[a-z!/][^>]*>/i.test(diagBlob), "no raw HTML tags in diagnostic");
  assert.ok(!diagBlob.includes(SECRET));
  // no secrets/Authorization/cookies/API keys in the safe diagnostic
  assert.ok(!/authorization|cookie|api[-_]?key|token|secret|password/i.test(diagBlob), diagBlob);
  // private prompt never captured
  assert.ok(!diagBlob.includes("private prompt"));
  // existing sanitized upstream_excerpt behavior kept
  assert.ok(!String(normalized.upstream_excerpt).includes(SECRET));
  assert.ok(String(normalized.upstream_excerpt).length <= 600);
  // hostile non-allowlisted response headers never appear
  assert.ok(!diagBlob.includes("X-Api-Key") && !diagBlob.includes("Cookie"));
});

test("no diagnostic when nothing safe is available", async () => {
  // No cf-* headers, no content-type, non-Cloudflare.
  const error = await captureHttpError(new Response(null, { status: 503 }));
  assert.equal(error.diagnostic, null);
  const normalized = normalizeProviderError("ninerouter", error, {});
  assert.ok(!("diagnostic" in normalized), "no diagnostic key when absent");
  assert.equal(normalized.code, "http_503", "existing code semantics preserved");
  assert.equal(normalized.retryable, true);
});

test("non-HTTP errors carry no diagnostic", () => {
  const normalized = normalizeProviderError("ninerouter", new Error("boom"), {});
  assert.ok(!("diagnostic" in normalized));
  const network = normalizeProviderError("ninerouter", new ProviderHttpError({ status: 0, code: "network_error", message: "x", retryable: true }), {});
  assert.ok(!("diagnostic" in network));
});

test("normalized provider error includes safe `diagnostic`", async () => {
  const error = await captureHttpError(cloudflare530(), { env: { NINEROUTER_API_KEY: SECRET } });
  const normalized = normalizeProviderError("ninerouter", error, { env: { NINEROUTER_API_KEY: SECRET } });
  assert.equal(normalized.code, "cloudflare_1033", "existing code semantics unchanged");
  assert.deepEqual(normalized.diagnostic, {
    "cf-error-type": "1033",
    "cf-error-origin": "origin",
    "cf-ray": "8f01abcd1234ef56-IAD",
    "content-type": "text/html; charset=UTF-8",
    "cloudflare_1xxx": "cloudflare_1033"
  });
  assert.ok(!JSON.stringify(normalized).includes(SECRET));
});

test("staging API X-Error-Detail includes safe `diagnostic` without changing `code`", async () => {
  const error = await captureHttpError(cloudflare530(), { env: { NINEROUTER_API_KEY: SECRET } });
  const res = normalizeForApi("ninerouter", error, new Request("https://x.test"), { NINEROUTER_API_KEY: SECRET });
  assert.equal(res.status, 530);
  const detail = JSON.parse(res.headers.get("X-Error-Detail") ?? "{}");
  assert.equal(detail.provider, "ninerouter");
  assert.equal(detail.code, "cloudflare_1033", "existing `code` semantics unchanged");
  assert.equal(detail.retryable, true);
  assert.deepEqual(detail.diagnostic, {
    "cf-error-type": "1033",
    "cf-error-origin": "origin",
    "cf-ray": "8f01abcd1234ef56-IAD",
    "content-type": "text/html; charset=UTF-8",
    "cloudflare_1xxx": "cloudflare_1033"
  });
  assert.ok(!res.headers.get("X-Error-Detail").includes(SECRET));
});

test("staging API X-Error-Detail omits `diagnostic` when absent", async () => {
  const error = await captureHttpError(new Response(null, { status: 503 }));
  const res = normalizeForApi("ninerouter", error, new Request("https://x.test"), {});
  const detail = JSON.parse(res.headers.get("X-Error-Detail") ?? "{}");
  assert.ok(!("diagnostic" in detail));
  assert.equal(detail.code, "http_503");
});

test("sanitized diagnostic values: header content is bounded, control-stripped, HTML-stripped, redacted", async () => {
  const response = new Response("x", {
    status: 502,
    headers: {
      "Content-Type": "text/html",
      "cf-error-origin": `https://user:${SECRET}@host.example/path?k=${SECRET}`,
      "cf-error-type": "<b>1033</b>"
    }
  });
  const error = await captureHttpError(response, { env: { NINEROUTER_API_KEY: SECRET } });
  const d = error.diagnostic;
  const blob = JSON.stringify(d);
  assert.ok(!blob.includes(SECRET), "no secret");
  assert.ok(!blob.includes(`user:${SECRET}`));
  assert.ok(!/\r|\n/.test(blob), "no CR/LF");
  assert.ok(!/<[a-z!/][^>]*>/i.test(blob), "no raw HTML");
  assert.ok((d["cf-error-origin"] ?? "").length <= 200);
  // control characters and stray markup are stripped from diagnostic values
  assert.equal(sanitizeDiagnosticValue("a\r\nb\u0000c <tag>d</tag>"), "a b c d");
  assert.ok(!sanitizeDiagnosticValue(`token=${SECRET}`, { NINEROUTER_API_KEY: SECRET }).includes(SECRET));
  assert.ok(!sanitizeDiagnosticValue(`https://user:pass@h.example/x?k=${SECRET}`).includes(SECRET));
});


// =====================================================================
// B1: mask credential-bearing URLs in ANY scheme + scheme-less userinfo,
// while preserving non-credential cf-error-origin / cf-ray.
// =====================================================================

const B1_SCHEMES = ["ftp", "redis", "ws", "wss", "scheme", "http", "https", "amqp", "mongodb"];

test("B1 masks any-scheme credential URLs + scheme-less userinfo; preserves non-credential values", () => {
  for (const scheme of B1_SCHEMES) {
    assert.equal(sanitizeDiagnosticValue(scheme + "://user:pass@host.example/path"), "[url]", scheme + "://user:pass@host");
    assert.equal(sanitizeDiagnosticValue(scheme + "://user@host.example"), "[url]", scheme + "://user@host");
  }
  // scheme-less userinfo@host
  assert.equal(sanitizeDiagnosticValue("user:pass@host.example"), "[url]");
  assert.equal(sanitizeDiagnosticValue("userinfo@host.example"), "[url]");
  assert.equal(sanitizeDiagnosticValue("user@host"), "[url]");
  assert.equal(sanitizeDiagnosticValue("user:pass@host"), "[url]");
  // no raw credentials survive
  for (const s of ["ftp://u:p@h", "redis://u@h", "ws://u:p@h", "u:p@h", "u@h"]) {
    const out = sanitizeDiagnosticValue(s);
    assert.ok(!out.includes("u:p"), out);
    assert.ok(!out.includes("@"), out);
  }
  // non-credential values preserved
  assert.equal(sanitizeDiagnosticValue("origin"), "origin");
  assert.equal(sanitizeDiagnosticValue("dns"), "dns");
  assert.equal(sanitizeDiagnosticValue("8f01abcd1234ef56-IAD"), "8f01abcd1234ef56-IAD");
});

test("B1 credential-bearing URLs in cf-error-origin / cf-ray never leak; non-credential preserved", async () => {
  const response = new Response("<html><h1>Error 1033</h1></html>", {
    status: 530,
    headers: {
      "Content-Type": "text/html", "Server": "cloudflare", "cf-error-type": "1033",
      "cf-error-origin": "redis://user:" + SECRET + "@host.example:6379",
      "cf-ray": "8f01abcd-IAD"
    }
  });
  const error = await captureHttpError(response, { env: { NINEROUTER_API_KEY: SECRET } });
  const d = error.diagnostic;
  assert.ok(!JSON.stringify(d).includes(SECRET), JSON.stringify(d));
  assert.ok(!JSON.stringify(d).includes("user:" + SECRET));
  assert.equal(d["cf-ray"], "8f01abcd-IAD", "non-credential cf-ray preserved");
  // safe origin variant preserved
  const safe = await captureHttpError(new Response("<html><h1>Error 1033</h1></html>", {
    status: 530, headers: { "Content-Type": "text/html", "Server": "cloudflare", "cf-error-type": "1033", "cf-error-origin": "origin", "cf-ray": "ray-1" }
  }));
  assert.equal(safe.diagnostic["cf-error-origin"], "origin");
  assert.equal(safe.diagnostic["cf-ray"], "ray-1");
});

test("B1 no raw URL credentials in staging X-Error-Detail", async () => {
  const response = new Response("<html><h1>Error 1033</h1></html>", {
    status: 530,
    headers: {
      "Content-Type": "text/html", "Server": "cloudflare", "cf-error-type": "1033",
      "cf-error-origin": "ftp://user:pass@host.example", "cf-ray": "ws://user@host.example"
    }
  });
  const error = await captureHttpError(response);
  const res = normalizeForApi("ninerouter", error, new Request("https://x.test"), {});
  const xed = res.headers.get("X-Error-Detail") ?? "";
  assert.ok(!xed.includes("user:pass"), xed);
  assert.ok(!xed.includes("user@"), xed);
  assert.ok(!xed.includes("ftp://user"), xed);
  assert.ok(!xed.includes("ws://user"), xed);
});

// =====================================================================
// B2: env threading; mask Bearer/Basic/Authorization; configured secret
// values verbatim-redacted inside allowlisted header values; re-sanitize
// at outward normalizeProviderError + normalizeForApi seams.
// =====================================================================

const KEY = "sk-test-secret-DO-NOT-EXPOSE-1234567890";

test("B2 masks Bearer/Basic/Authorization and configured key inside cf-ray / cf-error-origin", () => {
  assert.equal(sanitizeDiagnosticValue("Bearer " + KEY), "Bearer [redacted]");
  assert.equal(sanitizeDiagnosticValue("Basic " + KEY), "Basic [redacted]");
  assert.ok(!sanitizeDiagnosticValue("Authorization: Bearer " + KEY).includes(KEY));
  assert.ok(!sanitizeDiagnosticValue("Authorization Basic " + KEY).includes(KEY));
  // configured secret value verbatim-redacted when env is threaded
  assert.ok(!sanitizeDiagnosticValue(KEY, { NINEROUTER_API_KEY: KEY }).includes(KEY));
  assert.ok(!sanitizeDiagnosticValue("x " + KEY + " y", { GALAXY_API_KEY: KEY }).includes(KEY));
  assert.ok(!sanitizeDiagnosticValue("x " + KEY + " y", { SMARTSBIO_API_KEY: KEY }).includes(KEY));
  assert.ok(!sanitizeDiagnosticValue("x " + KEY + " y", { API_KEY: KEY }).includes(KEY));
});

function hostileKeyResponse() {
  return new Response("<html><h1>Error 1033</h1></html>", {
    status: 530,
    headers: {
      "Content-Type": "text/html", "Server": "cloudflare", "cf-error-type": "1033",
      "cf-error-origin": "Bearer " + KEY, "cf-ray": "Bearer " + KEY
    }
  });
}

test("B2 synthetic configured key + Bearer inside cf-ray/cf-error-origin does not leak (requestResponse, inner no-env)", async () => {
  // inner layer called WITHOUT explicit env
  const error = await captureHttpError(hostileKeyResponse());
  const blob = JSON.stringify(error.diagnostic);
  assert.ok(!blob.includes(KEY), blob);
  assert.ok(!blob.toLowerCase().includes("authorization"), blob);
});

test("B2 synthetic configured key + Bearer does not leak via normalizeProviderError", async () => {
  const error = await captureHttpError(hostileKeyResponse());
  const normalized = normalizeProviderError("ninerouter", error, { env: { NINEROUTER_API_KEY: KEY } });
  assert.ok(!JSON.stringify(normalized).includes(KEY));
  // also re-sanitize when inner capture had no env and outward called without env
  const reSanitized = normalizeProviderError("ninerouter", error, {});
  assert.ok(!JSON.stringify(reSanitized.diagnostic ?? {}).includes(KEY));
});

test("B2 synthetic configured key + Bearer does not leak via ninerouter.healthCheck", async () => {
  const { createAdapter } = await import("../providers/ninerouter/index.js");
  const adapter = createAdapter({
    NINEROUTER_ENABLED: "true", NINEROUTER_BASE_URL: "https://router.example.invalid/v1",
    NINEROUTER_API_KEY: KEY, NINEROUTER_MODEL: "auto", NINEROUTER_PAID_AUTHORIZED: "true"
  });
  const fetchImpl = async () => hostileKeyResponse();
  const health = await adapter.healthCheck({ fetch: fetchImpl });
  const blob = JSON.stringify(health);
  assert.ok(!blob.includes(KEY), blob);
  assert.equal(health.error.diagnostic.cloudflare_1xxx, "cloudflare_1033");
});

test("B2 synthetic configured key + Bearer does not leak via normalizeForApi + X-Error-Detail", async () => {
  const error = await captureHttpError(hostileKeyResponse());
  const res = normalizeForApi("ninerouter", error, new Request("https://x.test"), { NINEROUTER_API_KEY: KEY });
  const xed = res.headers.get("X-Error-Detail") ?? "";
  assert.ok(!xed.includes(KEY), xed);
  const detail = JSON.parse(xed);
  assert.equal(detail.code, "cloudflare_1033");
  assert.equal(detail.diagnostic.cloudflare_1xxx, "cloudflare_1033");
  assert.ok(!xed.includes("Bearer " + KEY));
});

// =====================================================================
// Robustness: diagnostic reads/sanitization never throw; throwing getters
// safe; entity-encoded HTML stripped; cloudflare_1xxx strict.
// =====================================================================

test("robustness: throwing header.get never breaks diagnostic capture", async () => {
  const headers = { get(name) { if (String(name).toLowerCase().startsWith("cf-")) throw new Error("hostile"); return null; } };
  const response = { ok: false, status: 530, headers, clone() { return { json: async () => { throw 0; }, text: async () => "Error 1033" }; } };
  const error = await captureHttpError(response);
  assert.ok(error, "no throw");
  assert.ok(error.diagnostic === null || typeof error.diagnostic === "object");
});

test("robustness: cloudflareDiagnosticCode header.get safe (no throwing-getter regression)", async () => {
  const headers = { get() { throw new Error("boom"); } };
  const response = { ok: false, status: 530, headers, clone() { return { json: async () => { throw 0; }, text: async () => "x" }; } };
  const error = await captureHttpError(response);
  assert.ok(error, "no throw");
});

test("robustness: sanitizeDiagnostic never throws; cloudflare_1xxx stays strict", async () => {
  const { sanitizeDiagnostic } = await import("../providers/common/contract.js");
  assert.equal(sanitizeDiagnostic({ "cf-ray": { toString() { throw new Error("x"); } } }), null);
  assert.deepEqual(sanitizeDiagnostic({ cloudflare_1xxx: "cloudflare_1033" }), { cloudflare_1xxx: "cloudflare_1033" });
  for (const bad of ["cloudflare_103", "cloudflare_10333", "cloudflare_2033", "cloudflare_1x3x", "1033", "cloudflare_1033 evil", "evil", "cloudflare_1033;drop"]) {
    assert.ok(!("cloudflare_1xxx" in (sanitizeDiagnostic({ cloudflare_1xxx: bad }) ?? {})), bad);
  }
});

test("robustness: entity-encoded HTML (&lt;/&gt;) stripped in diagnostic values", () => {
  const out = sanitizeDiagnosticValue("&lt;script&gt;alert(1)&lt;/script&gt; &#60;b&#62; &#x3c;i&#x3e;");
  assert.ok(!out.includes("&lt;") && !out.includes("&gt;"), out);
  assert.ok(!out.includes("<") && !out.includes(">"), out);
  assert.ok(!/&(lt|gt|#x?0*3[ce]);/i.test(out), out);
});


// =====================================================================
// B2 (9Router): construction-time `apiKey` is what Authorization sends,
// but `ctx.env` REPLACES construction env. For REDACTION ONLY, ninerouter
// threads `{ ...serverEnv(ctx), NINEROUTER_API_KEY: apiKey }`. No key leak.
// =====================================================================

test("B2 9Router construction-time synthetic key + ctx.env replacement omitting NINEROUTER_API_KEY: no leak", async () => {
  const { createAdapter } = await import("../providers/ninerouter/index.js");
  const KEY = "constructed-key-SYNTHETIC"; // synthetic; never a real secret
  const RESPONDER = () => new Response("<html><h1>Error 1033</h1></html>", {
    status: 530,
    headers: {
      "Content-Type": "text/html", "Server": "cloudflare", "cf-error-type": "1033",
      "cf-ray": KEY, "cf-error-origin": KEY // upstream echoes construction key in allowlisted headers
    }
  });

  // --- requestResponse level (inner seam) -------------------------------
  let reqErr = null;
  try {
    await requestResponse("ninerouter", async () => RESPONDER(), "https://router.example.invalid/v1/models",
      { headers: { Authorization: "Bearer " + KEY } },
      { attempts: 1, timeoutMs: 1000, env: { NINEROUTER_API_KEY: KEY } });
  } catch (e) { reqErr = e; }
  assert.ok(reqErr, "requestResponse rejects");
  assert.ok(!JSON.stringify(reqErr.diagnostic ?? {}).includes(KEY), "requestResponse: no key");

  // --- ninerouter.healthCheck ------------------------------------------
  const adapter = createAdapter({
    NINEROUTER_ENABLED: "true", NINEROUTER_BASE_URL: "https://router.example.invalid/v1",
    NINEROUTER_API_KEY: KEY, NINEROUTER_MODEL: "auto", NINEROUTER_PAID_AUTHORIZED: "true"
  });
  // ctx.env REPLACES construction env entirely; NINEROUTER_API_KEY omitted.
  const ctxEnv = {
    NINEROUTER_ENABLED: "true", NINEROUTER_BASE_URL: "https://router.example.invalid/v1",
    NINEROUTER_MODEL: "auto", NINEROUTER_PAID_AUTHORIZED: "true"
  };
  let seenAuthorization = null;
  const fetchImpl = async (_input, init = {}) => { seenAuthorization = init.headers?.Authorization ?? init.headers?.authorization ?? null; return RESPONDER(); };
  const health = await adapter.healthCheck({ env: ctxEnv, fetch: fetchImpl });
  assert.equal(health.ok, false, "530 -> unavailable");
  assert.ok(!JSON.stringify(health).includes(KEY), "ninerouter.healthCheck: no key");
  // Authorization behavior NOT altered: still construction-time key (not printed).
  assert.ok(String(seenAuthorization) === "Bearer " + KEY, "Authorization unchanged (construction key)");

  // --- normalizeForApi + staging X-Error-Detail ------------------------
  const env = {}; // outward called without construction key available
  const res = normalizeForApi("ninerouter", health.error, new Request("https://x.test"), env);
  assert.ok(!JSON.stringify(health.error ?? {}).includes(KEY));
  const xed = res.headers.get("X-Error-Detail") ?? "";
  assert.ok(!xed.includes(KEY), "normalizeForApi: no key in output");
  assert.ok(!xed.includes(KEY), "X-Error-Detail: no key");
  const normalized = normalizeProviderError("ninerouter", health.error, { env });
  assert.ok(!JSON.stringify(normalized).includes(KEY), "normalizeProviderError: no key");
  assert.equal(normalized.code, "cloudflare_1033", "code semantics unchanged");
});
