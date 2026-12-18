// Provider-status pure-module tests.
//
// No DOM, no network, no provider. classifyProviderStatus/providerHelpText are
// pure; the public GET /api/assistant/status payload describes model-provider
// availability, not whether the visitor has a human account.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  PROVIDER_STATUS,
  classifyProviderStatus,
  providerHelpText
} from "../public/js/provider-status.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../public/js/provider-status.js");

const AVAILABLE_PAYLOAD = {
  available: true,
  reason: null,
  auth_ok: true,
  reachable: true,
  enabled: true,
  configured: true,
  type: "ninerouter",
  notice: "AI-generated phrasing only. No scientific measurement or citation is asserted."
};

// ------------------------------------------------------------- shape / enum

test("PROVIDER_STATUS exposes LOADING, AVAILABLE, UNAUTHORIZED, UNAVAILABLE", () => {
  assert.deepEqual(
    Object.keys(PROVIDER_STATUS).sort(),
    ["AVAILABLE", "LOADING", "UNAUTHORIZED", "UNAVAILABLE"]
  );
  for (const key of ["LOADING", "AVAILABLE", "UNAUTHORIZED", "UNAVAILABLE"]) {
    assert.equal(typeof PROVIDER_STATUS[key], "string");
    assert.ok(PROVIDER_STATUS[key].length > 0);
  }
  // Distinct values.
  assert.equal(new Set(Object.values(PROVIDER_STATUS)).size, 4);
});

test("classifyProviderStatus returns the full mapped view", () => {
  const view = classifyProviderStatus(AVAILABLE_PAYLOAD);
  assert.deepEqual(Object.keys(view).sort(), [
    "authorized", "available", "configured", "enabled", "message", "notice", "reason", "status"
  ]);
});

// --------------------------------------------------- available + authorized

test("available + authorized server payload -> AVAILABLE", () => {
  const view = classifyProviderStatus(AVAILABLE_PAYLOAD);
  assert.equal(view.status, PROVIDER_STATUS.AVAILABLE);
  assert.equal(view.available, true);
  assert.equal(view.authorized, true);
  assert.equal(view.enabled, true);
  assert.equal(view.configured, true);
  assert.equal(view.reason, "");
  assert.equal(
    view.message,
    "Live model chat is available. Generated phrasing is unverified."
  );
  assert.equal(
    providerHelpText(view),
    "Live model chat is available. Generated phrasing is unverified."
  );
});

test("available===true is strict; truthy non-true is not available", () => {
  for (const value of ["true", 1, {}, [], "yes"]) {
    const view = classifyProviderStatus({ ...AVAILABLE_PAYLOAD, available: value });
    assert.equal(view.available, false, JSON.stringify(value));
    assert.equal(view.status, PROVIDER_STATUS.UNAVAILABLE);
  }
});

// ----------------------------------------------- available but unauthorized

test("provider-side auth failures never masquerade as visitor sign-in requirements", () => {
  const cases = [
    { available: false, reason: "human_session_required", auth_ok: null, enabled: true, configured: true },
    { available: false, reason: "auth_unconfigured", auth_ok: null, enabled: true, configured: true },
    { available: false, reason: "auth_failed", auth_ok: false, enabled: true, configured: true }
  ];
  for (const payload of cases) {
    const view = classifyProviderStatus(payload);
    assert.equal(view.status, PROVIDER_STATUS.UNAVAILABLE, payload.reason);
    assert.equal(view.available, false);
    assert.equal(view.authorized, false);
    assert.match(view.message, /Model provider is unavailable/);
    assert.doesNotMatch(view.message, /sign[ -]?in|signed-in/i);
  }
});

test("UNAUTHORIZED without server notice has no appended notice", () => {
  const view = classifyProviderStatus({ available: false, reason: "human_session_required" });
  assert.equal(view.message, "Private project actions require a verified researcher session.");
  assert.equal(
    providerHelpText({ status: PROVIDER_STATUS.UNAUTHORIZED }),
    "Private project actions require a verified researcher session."
  );
});

// --------------------------------------------------------------- unavailable

for (const reason of [
  "feature_flag_disabled",
  "missing_configuration",
  "provider_unavailable",
  "zero_cost_unverified",
  "no_enabled_llm_provider",
  "auth_failed"
]) {
  test(`unavailable (${reason}) -> UNAVAILABLE`, () => {
    // Upstream authentication failure is still provider unavailability.
    const authOk = reason === "auth_failed" ? false : null;
    const view = classifyProviderStatus({
      available: false,
      reason,
      auth_ok: authOk,
      reachable: false,
      enabled: reason !== "feature_flag_disabled",
      configured: reason !== "missing_configuration"
    });
    assert.equal(view.status, PROVIDER_STATUS.UNAVAILABLE, reason);
    assert.equal(view.available, false);
    assert.equal(view.message, `Model provider is unavailable. ${reason}`);
    assert.equal(providerHelpText(view), `Model provider is unavailable. ${reason}`);
  });
}

test("feature_flag_disabled (enabled=false) -> UNAVAILABLE", () => {
  const view = classifyProviderStatus({
    available: false, reason: "feature_flag_disabled", enabled: false, configured: true, auth_ok: null
  });
  assert.equal(view.status, PROVIDER_STATUS.UNAVAILABLE);
  assert.equal(view.enabled, false);
  assert.match(view.message, /Model provider is unavailable\. feature_flag_disabled/);
});

test("missing_configuration (configured=false) -> UNAVAILABLE", () => {
  const view = classifyProviderStatus({
    available: false, reason: "missing_configuration", enabled: true, configured: false, auth_ok: null
  });
  assert.equal(view.status, PROVIDER_STATUS.UNAVAILABLE);
  assert.equal(view.configured, false);
  assert.match(view.message, /Model provider is unavailable\. missing_configuration/);
});

test("provider_unavailable -> UNAVAILABLE", () => {
  const view = classifyProviderStatus({ available: false, reason: "provider_unavailable", reachable: false, auth_ok: null });
  assert.equal(view.status, PROVIDER_STATUS.UNAVAILABLE);
});

test("zero_cost_unverified -> UNAVAILABLE (not authorized provider)", () => {
  const view = classifyProviderStatus({
    available: false, reason: "zero_cost_unverified", enabled: true, configured: true, auth_ok: null
  });
  assert.equal(view.status, PROVIDER_STATUS.UNAVAILABLE);
  assert.equal(view.authorized, false);
  assert.match(view.message, /Model provider is unavailable\. zero_cost_unverified/);
});

// ------------------------------------------------------------- fail closed

test("null / malformed / empty payload -> UNAVAILABLE, never authorized", () => {
  for (const bad of [null, undefined, {}, [], "x", 0, false, { available: null }, { available: 1 }]) {
    const view = classifyProviderStatus(bad);
    assert.equal(view.available, false, JSON.stringify(bad));
    assert.equal(view.authorized, false, JSON.stringify(bad));
    assert.notEqual(view.status, PROVIDER_STATUS.AVAILABLE, JSON.stringify(bad));
    assert.notEqual(view.status, PROVIDER_STATUS.UNAUTHORIZED, JSON.stringify(bad));
    assert.equal(view.status, PROVIDER_STATUS.UNAVAILABLE, JSON.stringify(bad));
  }
});

test("no hardcode: reachable/enabled/configured/type alone never imply available/authorized", () => {
  const view = classifyProviderStatus({
    reachable: true, enabled: true, configured: true, type: "ninerouter", notice: "x"
  });
  assert.equal(view.available, false);
  assert.equal(view.authorized, false);
  assert.equal(view.status, PROVIDER_STATUS.UNAVAILABLE);
});

test("no hardcode: a previous success is not remembered; purity across calls", () => {
  const ok = classifyProviderStatus(AVAILABLE_PAYLOAD);
  assert.equal(ok.status, PROVIDER_STATUS.AVAILABLE);
  const next = classifyProviderStatus({ available: false, reason: "provider_unavailable" });
  assert.equal(next.status, PROVIDER_STATUS.UNAVAILABLE);
  assert.equal(next.available, false);
  assert.equal(next.authorized, false);
  // Re-running the available payload again yields the same result (no caching).
  assert.deepEqual(classifyProviderStatus(AVAILABLE_PAYLOAD), ok);
});

test("authorized requires server auth_ok===true; available does not imply authorized flag", () => {
  assert.equal(classifyProviderStatus({ available: true, auth_ok: true }).authorized, true);
  assert.equal(classifyProviderStatus({ available: true, auth_ok: null }).authorized, false);
  assert.equal(classifyProviderStatus({ available: true, auth_ok: false }).authorized, false);
  assert.equal(classifyProviderStatus({ available: true }).authorized, false);
  assert.equal(classifyProviderStatus({ auth_ok: true, available: false }).authorized, true);
  assert.equal(classifyProviderStatus({ auth_ok: true, available: false }).status, PROVIDER_STATUS.UNAVAILABLE);
});

// ------------------------------------------------------------- help text

test("providerHelpText: initial loading", () => {
  assert.equal(providerHelpText({ status: PROVIDER_STATUS.LOADING }), "Checking provider status…");
  assert.equal(providerHelpText({}), "Checking provider status…");
  assert.equal(providerHelpText(), "Checking provider status…");
  assert.equal(providerHelpText({ status: "nonsense" }), "Checking provider status…");
});

test("providerHelpText: available", () => {
  assert.equal(
    providerHelpText({ status: PROVIDER_STATUS.AVAILABLE, available: true, authorized: true }),
    "Live model chat is available. Generated phrasing is unverified."
  );
});

test("providerHelpText: unauthorized base + server notice", () => {
  assert.equal(
    providerHelpText({ status: PROVIDER_STATUS.UNAUTHORIZED }),
    "Private project actions require a verified researcher session."
  );
  assert.equal(
    providerHelpText({ status: PROVIDER_STATUS.UNAUTHORIZED, notice: "Sign in to continue." }),
    "Private project actions require a verified researcher session. Sign in to continue."
  );
});

test("providerHelpText: unavailable base + reason", () => {
  assert.equal(
    providerHelpText({ status: PROVIDER_STATUS.UNAVAILABLE }),
    "Model provider is unavailable."
  );
  assert.equal(
    providerHelpText({ status: PROVIDER_STATUS.UNAVAILABLE, reason: "zero_cost_unverified" }),
    "Model provider is unavailable. zero_cost_unverified"
  );
});

// ------------------------------------------------------------- purity

test("module is pure: no DOM, no network, no storage, no secrets, no nextAfterChat", () => {
  assert.doesNotMatch(source, /\bdocument\b/);
  assert.doesNotMatch(source, /\bfetch\b/);
  assert.doesNotMatch(source, /localStorage|sessionStorage/);
  assert.doesNotMatch(source, /\bwindow\b/);
  assert.doesNotMatch(source, /nextAfterChat/);
  assert.doesNotMatch(source, /NINEROUTER_API_KEY|api_key|Bearer |authorization\s*:/i);
  // No hardcoded availability.
  assert.doesNotMatch(source, /available:\s*true/);
  assert.doesNotMatch(source, /authorized:\s*true/);
});
