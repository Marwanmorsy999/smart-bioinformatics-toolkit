// M7.16A human (researcher) session helper — cookie-only, same-origin.
//
// This module never stores a token. It does not read or write localStorage,
// URLs, or the X-Agent-Token operator credential. Better Auth's /api/auth/*
// responses contain a session token, but normalizeSession() deliberately
// discards it: only the server-verified user id, email, name and expiry are
// surfaced to the UI. No email is sent, no OAuth/plugin is used, and no
// identity is ever invented locally.

export const AUTH_UNCONFIGURED_MESSAGE = "Authentication is not configured for this deployment";
export const AUTH_UNAVAILABLE_MESSAGE = "Authentication is unavailable; try again";

const AUTH_PATHS = Object.freeze({
  session: "/api/auth/get-session",
  signUp: "/api/auth/sign-up/email",
  signIn: "/api/auth/sign-in/email",
  signOut: "/api/auth/sign-out"
});

/**
 * Resolve the access mode from observed state. A verified human session always
 * takes precedence over the operator token; the operator credential is never a
 * substitute for a visitor login.
 */
export function chooseAccessMode({ session = null, operatorToken = "", localOnly = false } = {}) {
  if (session) return "session";
  if (!localOnly && String(operatorToken ?? "").trim()) return "operator";
  return "local";
}

/** Keep only non-secret identity fields. The raw session token is NOT copied. */
export function normalizeSession(body) {
  if (!body || typeof body !== "object") return null;
  const user = body.user;
  const session = body.session;
  if (!user || typeof user !== "object" || typeof user.id !== "string" || !user.id) return null;
  if (!session || typeof session !== "object" || typeof session.id !== "string" || !session.id) return null;
  return Object.freeze({
    userId: user.id,
    email: typeof user.email === "string" ? user.email : "",
    name: typeof user.name === "string" ? user.name : "",
    expiresAt: session.expiresAt ?? null
  });
}

async function request(path, method, payload, fetchImpl) {
  const options = { method, credentials: "same-origin", headers: {} };
  if (payload !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(payload);
  }
  const response = await fetchImpl(path, options);
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  const message = typeof body?.message === "string" ? body.message
    : typeof body?.error === "string" ? body.error : `HTTP ${response.status}`;
  // 503 is fail-closed, but it is not always "unconfigured": a handler fault
  // also returns 503. Only the explicit not-configured wording/code means the
  // deployment has no auth; every other 503 is a temporary unavailability.
  const detail = `${message} ${typeof body?.code === "string" ? body.code : ""}`.toLowerCase();
  const unconfigured = response.status === 503 &&
    (detail.includes("not configured") || detail.includes("auth_unconfigured"));
  return {
    status: response.status,
    ok: response.ok === true,
    unconfigured,
    unavailable: response.status === 503 && !unconfigured,
    message,
    body
  };
}

/** Ask the server whether the cookie resolves to a verified session. */
export async function getSession(fetchImpl = fetch) {
  const result = await request(AUTH_PATHS.session, "GET", undefined, fetchImpl);
  if (result.unconfigured) return { state: "unconfigured", message: AUTH_UNCONFIGURED_MESSAGE };
  if (result.unavailable) return { state: "error", status: 503, message: AUTH_UNAVAILABLE_MESSAGE };
  if (!result.ok) return { state: "error", status: result.status, message: result.message };
  const session = normalizeSession(result.body);
  return session ? { state: "signed-in", session } : { state: "signed-out" };
}

/**
 * Create an email/password account. Better Auth requires a name; callers may
 * leave it blank and the email local-part is used. We re-read get-session
 * afterwards so the UI only reports what the SERVER verified.
 */
export async function signUp({ email, password, name = "" }, fetchImpl = fetch) {
  const payload = {
    email: String(email ?? "").trim(),
    password: String(password ?? ""),
    name: String(name ?? "").trim() || String(email ?? "").split("@")[0] || "Researcher"
  };
  const result = await request(AUTH_PATHS.signUp, "POST", payload, fetchImpl);
  if (result.unconfigured) return { ok: false, state: "unconfigured", message: AUTH_UNCONFIGURED_MESSAGE };
  if (result.unavailable) return { ok: false, state: "error", status: 503, message: AUTH_UNAVAILABLE_MESSAGE };
  if (!result.ok) return { ok: false, state: "error", status: result.status, message: result.message };
  return { ok: true, ...(await getSession(fetchImpl)) };
}

export async function signIn({ email, password }, fetchImpl = fetch) {
  const payload = {
    email: String(email ?? "").trim(),
    password: String(password ?? "")
  };
  const result = await request(AUTH_PATHS.signIn, "POST", payload, fetchImpl);
  if (result.unconfigured) return { ok: false, state: "unconfigured", message: AUTH_UNCONFIGURED_MESSAGE };
  if (result.unavailable) return { ok: false, state: "error", status: 503, message: AUTH_UNAVAILABLE_MESSAGE };
  if (!result.ok) return { ok: false, state: "error", status: result.status, message: result.message };
  return { ok: true, ...(await getSession(fetchImpl)) };
}

export async function signOut(fetchImpl = fetch) {
  const result = await request(AUTH_PATHS.signOut, "POST", undefined, fetchImpl);
  if (result.unconfigured) return { ok: false, state: "unconfigured", message: AUTH_UNCONFIGURED_MESSAGE };
  if (result.unavailable) return { ok: false, state: "error", status: 503, message: AUTH_UNAVAILABLE_MESSAGE };
  if (!result.ok) return { ok: false, state: "error", status: result.status, message: result.message };
  return { ok: true, ...(await getSession(fetchImpl)) };
}
