// Strict zero-cost routing gate for the 9Router provider.
//
// This is an ENFORCEABLE, FAIL-CLOSED gate in application code. It reads
// SERVER-ONLY environment variables. Nothing here ever reads a request field,
// a header, a browser body or provider-supplied data. A model-discovery call
// or any inference call is blocked BEFORE any network call is made when the
// gate is not fully satisfied. There is NO paid fallback: if zero cost cannot
// be established, model discovery and inference stay disabled and callers
// receive the honest typed reason `zero_cost_unverified`.
//
// Required (all three, exact server-only values; nothing else can open it):
//   NINEROUTER_ZERO_COST_VERIFIED === "true"
//     Operator attestation that the upstream 9Router deployment is configured
//     so that every route AND every fallback is zero-cost. This app cannot
//     independently prove upstream account billing; see
//     docs/NINEROUTER_ZERO_COST.md. Any other value (unset, "1", "TRUE",
//     "yes", ...) keeps the gate closed.
//   NINEROUTER_MODEL === "auto"
//     The server-selected model id is exactly `auto`. Request-supplied model
//     fields are never trusted and never override this. No manual model
//     selection is possible.
//   NINEROUTER_ZERO_COST_POLICY === "zero-cost-only"
//     Documented server-side router policy variable. The operator attests
//     that the upstream router is configured to enumerate ONLY zero-cost
//     routes/fallbacks and to DENY paid providers. (If the upstream 9Router
//     version exposes its own no-paid / zero-cost-only switch, the operator
//     must ALSO enable it upstream; this app cannot verify that.) Any other
//     value keeps the gate closed.
//
// The existing NINEROUTER_ENABLED === "true" flag and NINEROUTER_BASE_URL /
// NINEROUTER_API_KEY configuration are still required separately; this gate
// is in ADDITION to them, never a replacement.

import { ProviderHttpError } from "../common/retry.js";

export const ZERO_COST_REASON = "zero_cost_unverified";
export const ZERO_COST_VERIFIED_ENV = "NINEROUTER_ZERO_COST_VERIFIED";
export const ZERO_COST_POLICY_ENV = "NINEROUTER_ZERO_COST_POLICY";
export const ZERO_COST_POLICY_VALUE = "zero-cost-only";
export const MODEL_ENV = "NINEROUTER_MODEL";
export const REQUIRED_MODEL = "auto";

export const ZERO_COST_MESSAGE =
  "9Router zero-cost routing is not verified. Model discovery and inference are blocked before any network call. " +
  `Set server-only ${ZERO_COST_VERIFIED_ENV}=true, ${MODEL_ENV}=${REQUIRED_MODEL} and ${ZERO_COST_POLICY_ENV}=${ZERO_COST_POLICY_VALUE}; ` +
  "the upstream router must be operator-attested to enumerate only zero-cost routes/fallbacks and deny paid providers. No paid fallback exists.";

/**
 * Evaluate the gate. Server-only env in; never any request data.
 * @returns {{ satisfied: boolean, reason: string|null, checks: object }}
 */
export function zeroCostGate(env = {}) {
  const source = env && typeof env === "object" ? env : {};
  const checks = Object.freeze({
    zero_cost_verified: source[ZERO_COST_VERIFIED_ENV] === "true",
    model_auto: source[MODEL_ENV] === REQUIRED_MODEL,
    zero_cost_policy: source[ZERO_COST_POLICY_ENV] === ZERO_COST_POLICY_VALUE
  });
  const satisfied = checks.zero_cost_verified && checks.model_auto && checks.zero_cost_policy;
  return Object.freeze({ satisfied, reason: satisfied ? null : ZERO_COST_REASON, checks });
}

/** Typed fail-closed error. Retryable is false: retrying cannot open a closed gate. */
export function zeroCostError() {
  return new ProviderHttpError({
    status: 0,
    code: ZERO_COST_REASON,
    message: ZERO_COST_MESSAGE,
    retryable: false
  });
}

/** Throw unless the gate is satisfied. Called before ANY network call. */
export function requireZeroCost(env = {}) {
  const gate = zeroCostGate(env);
  if (!gate.satisfied) throw zeroCostError();
  return gate;
}

// ---------------------------------------------------------------------------
// EXPLICIT PAID-AUTHORIZED OPERATING MODE
//
// The project owner may grant standing authorization to spend. This is an
// EXPLICIT, server-only flag. When ${PAID_AUTHORIZED_ENV} === "true", genuine
// PAID inference is permitted; upstream zero-cost verification is NOT required
// and no upstream billing disclosure is needed to establish that permission.
//
// This NEVER weakens anything else: provider must still be enabled +
// configured, model selection stays server-owned uto, authenticated human
// sessions are still required, request validation + timeouts + error handling +
// usage accounting + governor are unchanged, no provider is silently switched,
// no credential is exposed. Without EITHER verified zero-cost OR explicit
// paid-authorized, inference stays FAIL-CLOSED. No paid fallback is added.
export const PAID_AUTHORIZED_ENV = "NINEROUTER_PAID_AUTHORIZED";
export const PAID_AUTHORIZED_REASON = "paid_authorization_unset";
export const INFERENCE_BLOCKED_REASON = "inference_not_authorized";

export function paidAuthorizedGate(env = {}) {
  const source = env && typeof env === "object" ? env : {};
  const paidAuthorized = source[PAID_AUTHORIZED_ENV] === "true";
  return Object.freeze({
    paid_authorized: paidAuthorized,
    satisfied: paidAuthorized,
    reason: paidAuthorized ? null : PAID_AUTHORIZED_REASON,
    checks: Object.freeze({
      paid_authorized: paidAuthorized,
      model_auto: source[MODEL_ENV] === REQUIRED_MODEL
    })
  });
}

/**
 * Inference is allowed if EITHER strict zero-cost is verified OR explicit
 * paid-authorized mode is on. Server-only env; never any request data. No
 * paid fallback; provider enable + configuration are checked separately.
 */
export function inferenceAllowed(env = {}) {
  const zeroCost = zeroCostGate(env);
  const paid = paidAuthorizedGate(env);
  const satisfied = zeroCost.satisfied || paid.satisfied;
  return Object.freeze({
    satisfied,
    reason: satisfied ? null : INFERENCE_BLOCKED_REASON,
    zero_cost: zeroCost,
    paid_authorized: paid.paid_authorized,
    mode: zeroCost.satisfied ? "zero_cost" : (paid.satisfied ? "paid_authorized" : "blocked"),
    checks: Object.freeze({ ...zeroCost.checks, paid_authorized: paid.paid_authorized })
  });
}

/** Typed fail-closed error when neither zero-cost nor paid-authorized. */
export function inferenceBlockedError() {
  return new ProviderHttpError({
    status: 0,
    code: INFERENCE_BLOCKED_REASON,
    message:
      "9Router inference is not authorized. Set server-only " + PAID_AUTHORIZED_ENV + "=true for explicit paid-authorized mode, " +
      "or satisfy the strict zero-cost gate (" + ZERO_COST_VERIFIED_ENV + "=true, " + MODEL_ENV + "=" + REQUIRED_MODEL + ", " + ZERO_COST_POLICY_ENV + "=" + ZERO_COST_POLICY_VALUE + "). No paid fallback exists.",
    retryable: false
  });
}

/** Throw unless inference is allowed (zero-cost verified OR paid-authorized). */
export function requireInferenceAllowed(env = {}) {
  const gate = inferenceAllowed(env);
  if (!gate.satisfied) throw inferenceBlockedError();
  return gate;
}