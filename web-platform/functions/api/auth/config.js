// M7.15 per-request Better Auth configuration factory (ported from M7.5-B1).
//
// Nothing in this module creates an auth instance at import time. Worker
// bindings (`env.AI_DB`, `env.BLAST_DB`, `env.BETTER_AUTH_SECRET`) are
// request-scoped, so a module-level instance would either capture the wrong
// environment or leak one request's bindings into another. `createAuth` is
// called fresh for every validation attempt (see ./_lib.js) and for every
// /api/auth/* request (see worker.js).
//
// NO OAuth provider, NO plugin, NO mail-provider credential, NO account
// config is invented. Built-in email/password is enabled but no email is ever
// sent (requireEmailVerification=false; no send-* hook is configured).

import { betterAuth } from "better-auth";

// Better Auth's in-memory limiter is not shared across Worker isolates, and a
// database-backed limiter would require an extra table. Rate limiting is
// explicitly OFF; Cloudflare already sits in front of the Worker.
const RATE_LIMIT = { enabled: false };

// Harmless placeholder; `getSession` always passes the request's own origin
// and worker.js passes `{ baseURL: origin }`. This is NOT a credential.
const DEFAULT_BASE_URL = "https://localhost";

// Built-in email/password only. No OAuth, no plugins, no email sending.
const EMAIL_AND_PASSWORD = {
  enabled: true,
  requireEmailVerification: false
};

/**
 * Build a fresh Better Auth instance for a single request.
 *
 * @param {object} env Worker bindings for this request (AI_DB, BLAST_DB,
 *   BETTER_AUTH_SECRET, ...).
 * @param {object} overrides Per-call replacements. `database`, `secret` and
 *   `baseURL` are top-level replacements; `rateLimit` and `advanced` are
 *   shallow-merged so callers can adjust one sub-option without discarding
 *   the M7.15 security defaults. No plugin is ever accepted.
 * @returns {ReturnType<typeof betterAuth>}
 */
export function createAuth(env = {}, overrides = {}) {
  const {
    database,
    secret,
    baseURL,
    rateLimit,
    advanced,
    emailAndPassword,
    plugins: _ignoredPlugins,
    ...extra
  } = overrides;

  return betterAuth({
    // Better Auth core tables live in the BLAST_DB D1 binding (B1 decision).
    // AI_DB is the control-plane alias used by handlers; when both are
    // present, BLAST_DB remains authoritative for identity.
    database: database ?? env.BLAST_DB ?? env.AI_DB ?? null,
    secret: secret ?? env.BETTER_AUTH_SECRET,
    baseURL: baseURL ?? env.BETTER_AUTH_BASE_URL ?? DEFAULT_BASE_URL,
    rateLimit: { ...RATE_LIMIT, ...(rateLimit ?? {}) },
    advanced: {
      // `cf-connecting-ip` is the only client-IP header we trust on Cloudflare.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      // The additive 0014_identity migration matches Better Auth's schema;
      // validate it. Application-owned tables are ignored by Better Auth.
      database: { validateSchema: true },
      ...(advanced ?? {})
    },
    emailAndPassword: { ...EMAIL_AND_PASSWORD, ...(emailAndPassword ?? {}) },
    // Plugins are intentionally not exposed. A caller-supplied plugins array
    // is dropped, never wired in.
    plugins: [],
    ...extra
  });
}

// Exported for tests that assert the exact M7.15 option set without
// constructing a Better Auth instance.
export const AUTH_DEFAULTS = Object.freeze({
  rateLimit: Object.freeze(RATE_LIMIT),
  ipAddressHeaders: Object.freeze(["cf-connecting-ip"]),
  validateSchema: true,
  defaultBaseURL: DEFAULT_BASE_URL,
  emailAndPassword: Object.freeze(EMAIL_AND_PASSWORD),
  plugins: Object.freeze([])
});
