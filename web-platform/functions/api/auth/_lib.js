// M7.15 server-side session resolution + principal helper (ported from M7.5-B1).
//
// Contract of getSession(request, env, overrides?):
//   null                                  -> no session (including no cookie,
//                                            invalid/expired/revoked cookie,
//                                            or a store error); fail closed.
//   { user: { id }, session: { id, expiresAt } }
//                                         -> minimal verified human identity.
//   { error: "auth_unconfigured" }         -> an auth cookie was presented but
//                                            this deployment is not configured
//                                            to validate it. Distinct from
//                                            "no session" so callers can return
//                                            503 instead of 401.
// No raw session token, email, name or secret is ever returned or logged.
//
// X-Agent-Token is intentionally ignored here: it is the operator credential
// and must never be promoted to a human identity. Operator authentication is a
// separate principal (see requirePrincipal / requireOperator).

import { createAuth } from "./config.js";
import { errorResponse, agentTokenError, getDb } from "../ai/_lib.js";

export const AUTH_UNCONFIGURED = "auth_unconfigured";
export const AUTH_ERROR_STATUS = Object.freeze({ [AUTH_UNCONFIGURED]: 503 });

export function isAuthUnconfigured(result) {
  return !!result && typeof result === "object" && result.error === AUTH_UNCONFIGURED;
}

// Better Auth's default session cookie names. getSessionCookie() in
// better-auth checks the `__Secure-` variant and the legacy hyphen form too.
// Only NAMES are inspected here; cookie values are never read, logged or
// returned by this module's own logic (Better Auth reads them internally).
const SESSION_COOKIE_SUFFIXES = ["session_token", "session_data"];

function sessionCookieNames(options = {}) {
  const prefix = options.advanced?.cookiePrefix ?? "better-auth";
  const tokenName = options.session?.cookieName ?? "session_token";
  const names = new Set();
  for (const suffix of SESSION_COOKIE_SUFFIXES) {
    const name = suffix === "session_token" ? tokenName : suffix;
    names.add(`${prefix}.${name}`);
    names.add(`__Secure-${prefix}.${name}`);
    names.add(`${prefix}-${name}`);
    names.add(`__Secure-${prefix}-${name}`);
  }
  return names;
}

export function hasSessionCookie(request, options = {}) {
  if (!request || typeof request.headers?.get !== "function") return false;
  const header = request.headers.get("cookie");
  if (!header) return false;
  const names = sessionCookieNames(options);
  for (const part of header.split(";")) {
    const name = part.slice(0, part.indexOf("=") === -1 ? undefined : part.indexOf("=")).trim();
    if (names.has(name)) return true;
  }
  return false;
}

function requestOrigin(request) {
  try {
    return new URL(request.url).origin;
  } catch {
    return undefined;
  }
}

function configuredForValidation(env) {
  const secret = env?.BETTER_AUTH_SECRET;
  return typeof secret === "string" && secret.length > 0 && env?.AUTH_ENABLED === "true";
}

// Better Auth returns `null` for an invalid/expired/revoked cookie. A THROWN
// error from the session store is a D1/auth-store fault and must be reported
// as unavailable (503), never mislabelled as an anonymous request (401).
function isInvalidSessionError(error) {
  const text = `${String(error?.name ?? "")} ${String(error?.code ?? "")} ${String(error?.message ?? "")}`.toLowerCase();
  return /invalid|expired|revoked|unauthor|malformed|signature|not found/.test(text)
    && !/d1|sqlite|database|no such table|no such column|sql/i.test(text);
}

/**
 * Resolve a human session from the request's HttpOnly cookie only.
 *
 * X-Agent-Token is intentionally ignored. Browser-supplied user ids are never
 * accepted; the only id returned is the one Better Auth resolved from the
 * signed cookie and the D1 session row.
 */
export async function getSession(request, env, overrides = {}) {
  // Unauthenticated is NOT the same as unconfigured. A visitor with no auth
  // cookie stays anonymous even when the deployment has no secret/flag yet.
  if (!hasSessionCookie(request, overrides)) return null;

  if (!configuredForValidation(env)) return { error: AUTH_UNCONFIGURED };

  const auth = createAuth(env, {
    ...overrides,
    baseURL: overrides.baseURL ?? requestOrigin(request)
  });

  let session;
  try {
    session = await auth.api.getSession({ headers: request.headers });
  } catch (error) {
    // Never leak the underlying error (it may quote a token). Invalid/expired
    // cookies stay anonymous; a store/D1 fault is truthfully unavailable.
    return isInvalidSessionError(error) ? null : { error: AUTH_UNCONFIGURED };
  }
  if (!session?.session || !session?.user?.id || !session.session.id) return null;

  const expiresAt = session.session.expiresAt;
  return {
    user: { id: String(session.user.id) },
    session: {
      id: String(session.session.id),
      expiresAt: expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt
    }
  };
}

/**
 * Optional adapter: translate the typed unconfigured result into a response
 * using the project's existing errorResponse/baseHeaders conventions.
 * Returns null for every other getSession result.
 */
export function authErrorResponse(request, result) {
  if (!isAuthUnconfigured(result)) return null;
  return errorResponse("Authentication is not configured for this deployment.", AUTH_ERROR_STATUS[AUTH_UNCONFIGURED], request);
}

// --------------------------------------------------------------- principal

const HUMAN_OWNER_PREFIX = "usr_";
const OPERATOR_OWNER_PREFIX = "owner_";

async function sha256Hex(text) {
  if (!globalThis.crypto?.subtle) throw new Error("WebCrypto unavailable");
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Non-secret operator owner: owner_<sha256(AI_AGENT_TOKEN)[:16]>. */
export async function operatorOwner(token) {
  const hex = await sha256Hex(token);
  return `${OPERATOR_OWNER_PREFIX}${hex.slice(0, 16)}`;
}

/** Human owner: usr_<userId>. The userId comes only from a verified session. */
export function humanOwner(userId) {
  return `${HUMAN_OWNER_PREFIX}${String(userId)}`;
}

/**
 * Resolve the authenticated principal for a request. Fail closed.
 *
 * Returns:
 *   { kind: "human", owner: "usr_<userId>", userId }      server-verified session
 *   { kind: "operator", owner: "owner_<sha256(AI_AGENT_TOKEN)[:16]>" }
 *                                                          valid X-Agent-Token
 *   null                                                   anonymous (caller -> 401)
 *   { error: "auth_unconfigured" }                         human cookie present
 *                                                          but auth not configured
 *                                                          (caller -> 503 via
 *                                                           authErrorResponse)
 *
 * X-Agent-Token is never promoted to a human identity; a human session is
 * never satisfied by the shared operator token. The operator token is separate.
 */
export async function requirePrincipal(request, env) {
  // Human session first. A presented human cookie that cannot be validated
  // because the deployment is unconfigured is distinct from anonymous.
  const session = await getSession(request, env);
  if (isAuthUnconfigured(session)) return { error: AUTH_UNCONFIGURED };
  if (session && session.user && session.user.id) {
    const userId = String(session.user.id);
    return { kind: "human", owner: humanOwner(userId), userId };
  }

  // Operator/agent token. Reuses agentTokenError (constant-time, configured
  // check). An invalid or unconfigured operator token simply is not an
  // operator; combined with no human session this is anonymous.
  const operatorTokenError = agentTokenError(request, env);
  if (operatorTokenError === null) {
    let owner;
    try {
      owner = await operatorOwner(env.AI_AGENT_TOKEN);
    } catch {
      return { error: AUTH_UNCONFIGURED };
    }
    return { kind: "operator", owner };
  }

  return null;
}


/**
 * Resolve a HUMAN session only. The operator token is deliberately rejected:
 * it authorizes agent/operator operations, but cannot grant consent or trigger
 * user-facing external provider egress on behalf of a human.
 */
export async function requireHumanPrincipal(request, env) {
  const session = await getSession(request, env);
  if (isAuthUnconfigured(session)) return { error: AUTH_UNCONFIGURED };
  if (session && session.user && session.user.id) {
    const userId = String(session.user.id);
    return { kind: "human", owner: humanOwner(userId), userId };
  }
  return null;
}

// Convenience: map a requirePrincipal result to an HTTP response, or null.
export function principalErrorResponse(request, result) {
  if (isAuthUnconfigured(result)) return authErrorResponse(request, result);
  if (result === null || result === undefined) {
    return errorResponse("Authentication required.", 401, request);
  }
  return null;
}

// Re-export DB selector for auth wiring; matches getDb(env).
export { getDb };

// Operator-only authorization is unchanged: existing requireOwner/agentTokenError.
export { agentTokenError };
