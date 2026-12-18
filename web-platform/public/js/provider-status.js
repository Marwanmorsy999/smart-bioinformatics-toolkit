/* Pure provider-status classification for the research-assistant composer.
 *
 * No DOM, no network, no storage, no secrets. The authenticated
 * GET /api/assistant/status payload is the ONLY source of truth:
 * availability and authorization are never inferred, hardcoded, or remembered
 * across calls. A previous successful request proves nothing about the next;
 * a previously granted authorization is not authorization now. Fail closed.
 */

export const PROVIDER_STATUS = Object.freeze({
  LOADING: "loading",
  AVAILABLE: "available",
  UNAUTHORIZED: "unauthorized",
  UNAVAILABLE: "unavailable"
});

export const PROVIDER_HELP = Object.freeze({
  LOADING: "Checking provider status…",
  AVAILABLE: "Live model chat is available. Generated phrasing is unverified.",
  UNAUTHORIZED: "Live model chat requires a verified signed-in session.",
  UNAVAILABLE: "Model provider is unavailable."
});

// Public chat does not require a researcher session. Provider authentication
// failures are provider availability failures, never a visitor sign-in prompt.

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Map a GET /api/assistant/status payload to a stable view.
 *
 * @param {object|null} data Server payload. Fields read:
 *   available, reason, auth_ok, reachable, enabled, configured, type, notice.
 *   auth_ok describes the upstream model provider, never the visitor session.
 * @returns {{ status: string, available: boolean, authorized: boolean,
 *   enabled: boolean, configured: boolean, reason: string, message: string,
 *   notice: string }}
 *
 * `available===true` -> AVAILABLE.
 * `reason==='human_session_required'||reason==='auth_unconfigured'`
 *   (or `auth_ok===false`) -> UNAUTHORIZED.
 * `available!==true` -> UNAVAILABLE.
 * `available` and `authorized` are true ONLY if the server explicitly says so;
 * nothing is inferred from `reachable`, `enabled`, `configured`, `type`, or a
 * previous response.
 */
export function classifyProviderStatus(data) {
  const obj = data && typeof data === "object" ? data : {};
  const available = obj.available === true;
  const reason = text(obj.reason);
  const authOk = obj.auth_ok === true ? true : obj.auth_ok === false ? false : null;
  const enabled = obj.enabled === true;
  const configured = obj.configured === true;
  const notice = text(obj.notice);

  // This endpoint describes the model provider. Its auth_ok field refers to
  // provider-side credentials and must never be interpreted as human login.
  // The current public assistant is usable without an account.
  const status = available ? PROVIDER_STATUS.AVAILABLE : PROVIDER_STATUS.UNAVAILABLE;

  const view = {
    status,
    available,
    // Never mark authorized unless the server explicitly says so.
    authorized: authOk === true,
    enabled,
    configured,
    reason,
    message: "",
    notice
  };
  view.message = providerHelpText(view);
  return view;
}

/**
 * Accurate help text per state. Never asserts availability from client data.
 *
 * loading     -> "Checking provider status…"
 * available   -> "Live model chat is available. Generated phrasing is unverified."
 * unauthorized-> "Live model chat requires a verified signed-in session." + server `notice` if any
 * unavailable -> "Model provider is unavailable." + reason
 */
export function providerHelpText(view = {}) {
  const status = view && view.status ? view.status : PROVIDER_STATUS.LOADING;
  switch (status) {
    case PROVIDER_STATUS.AVAILABLE:
      return PROVIDER_HELP.AVAILABLE;
    case PROVIDER_STATUS.UNAUTHORIZED: {
      const base = PROVIDER_HELP.UNAUTHORIZED;
      const notice = text(view.notice) || text(view.serverNotice);
      return notice && notice !== base ? `${base} ${notice}` : base;
    }
    case PROVIDER_STATUS.UNAVAILABLE: {
      const base = PROVIDER_HELP.UNAVAILABLE;
      const reason = text(view.reason);
      return reason ? `${base} ${reason}` : base;
    }
    case PROVIDER_STATUS.LOADING:
    default:
      return PROVIDER_HELP.LOADING;
  }
}
