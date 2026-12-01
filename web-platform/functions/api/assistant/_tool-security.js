// M7.21.1 — server-created tool context and INDEPENDENT tool-level authorization.
//
// A chat request may only dispatch tools with an immutable context created here
// from a verified human session. Model-generated arguments can never supply an
// owner/researcher identity: every result-reading tool calls
// `authorizeStoredResultAccess` and re-verifies the session against authoritative
// stored ownership rows BEFORE the result table is read. No scientific field,
// stored artifact or ownership id is included in a denial.

import {
  errorResponse, jsonResponse
} from "../ai/_lib.js";
import {
  isAuthUnconfigured, requireHumanPrincipal
} from "../auth/_lib.js";
import {
  authorizeMicrobiomeAccess, isPublicDemoRun
} from "../ai/workflows/microbiome/ownership.js";
import { authorizeRunAccess } from "../ai/run_ownership.js";

export const TOOL_DENIAL = Object.freeze({
  error: "Access to this stored result was denied.",
  code: "result_access_denied"
});

const TRUSTED_CONTEXTS = new WeakSet();

function newRequestId() {
  if (globalThis.crypto?.randomUUID) return `req_${globalThis.crypto.randomUUID()}`;
  if (globalThis.crypto?.getRandomValues) {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return `req_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }
  return "req_unavailable";
}

/**
 * Create the only context shape accepted by result-reading assistant tools.
 * The owner is derived exclusively from a server-verified human principal.
 */
export function createToolContext(request, env, principal, options = {}) {
  if (!principal || principal.kind !== "human" || !principal.owner) return null;
  const context = Object.freeze({
    owner: String(principal.owner),
    principalKind: "human",
    userId: principal.userId ? String(principal.userId) : null,
    requestId: options.requestId ?? newRequestId(),
    request,
    env
  });
  TRUSTED_CONTEXTS.add(context);
  return context;
}

/** Resolve the verified human context for a request, or a typed HTTP error. */
export async function createVerifiedToolContext(request, env) {
  const principal = await requireHumanPrincipal(request, env);
  if (isAuthUnconfigured(principal)) {
    return { error: errorResponse("Authentication is not configured for this deployment.", 503, request) };
  }
  if (!principal || principal.kind !== "human" || !principal.owner) {
    return {
      error: jsonResponse({
        error: "A verified human session is required for AI chat; an operator token cannot access private results.",
        code: "sign_in_required",
        type: "assistant_provider_unavailable",
        reason: "sign_in_required",
        available: false,
        generated: false,
        execution_mode: "real"
      }, 401, request)
    };
  }
  return { context: createToolContext(request, env, principal) };
}

export function isTrustedToolContext(context) {
  return Boolean(context) && TRUSTED_CONTEXTS.has(context);
}

function denial(code = TOOL_DENIAL.code) {
  return { error: { code, message: TOOL_DENIAL.error } };
}

/**
 * Independent authorization for a stored-result tool. Returns
 * `{ allowed: true, owner, demo }` or `{ error }`. It performs NO result-table
 * read: callers may only read the stored result after `allowed === true`.
 *
 * `kind` is "microbiome" or "protein". The owner is re-verified from the
 * original request through the authoritative gate for that storage model;
 * a caller-supplied owner in tool arguments is never consulted.
 */
export async function authorizeStoredResultAccess({ context, kind, runId } = {}) {
  if (!isTrustedToolContext(context)) return denial();
  if (context.principalKind !== "human" || !/^usr_/.test(context.owner)) return denial();
  if (typeof runId !== "string" || !/^job_[0-9a-f]{16}$/.test(runId)) return denial("invalid_arguments");

  // Rebind the gate to the SERVER request/env captured in the frozen context.
  // Options cannot inject a principal: the gate uses this resolver only.
  const principalResolver = () => requireHumanPrincipal(context.request, context.env);
  let decision;
  try {
    decision = kind === "microbiome"
      ? await authorizeMicrobiomeAccess(context.request, context.env, runId, { principalResolver })
      : await authorizeRunAccess(context.request, context.env, runId, { principalResolver, kind: "protein" });
  } catch {
    return denial("result_authorization_unavailable");
  }
  if (decision.response || !decision.allowed) return denial();

  // The public demo is an explicit, stored-row-granted exception for the
  // microbiome read path ONLY. It is never a protein result.
  if (kind === "protein" && (decision.demo || decision.operator)) return denial();
  if (kind === "microbiome" && decision.demo) {
    if (!isPublicDemoRun(runId)) return denial();
    return { allowed: true, owner: null, demo: true };
  }
  if (decision.owner !== context.owner) return denial();
  return { allowed: true, owner: decision.owner, demo: false };
}
