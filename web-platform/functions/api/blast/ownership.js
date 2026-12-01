// M7.21.3 HTTP-boundary authorization for every /api/blast/** route.
//
// Identity is resolved first, then a metadata-only D1 projection resolves the
// stored owner. No result_tsv, FASTA, RID hash or owner value is ever included
// in a denial body, and no NCBI egress happens before this gate succeeds. The
// pure handle* functions stay usable by existing direct-call tests; the Worker
// only reaches them through these gates.

import {
  authErrorResponse,
  operatorOwner,
  requireHumanPrincipal,
  requirePrincipal
} from "../auth/_lib.js";
// Production defines only BLAST_DB; AI_DB is a test-only alias for the app
// tables, so getDb(env) falls back to BLAST_DB. Never swap the binding order.
import { getDb, getRow } from "../ai/_lib.js";
import { errorResponse, isValidRid, jsonResponse, SQL as BLAST_SQL } from "./_lib.js";

const SIGN_IN_REQUIRED = Object.freeze({
  error: "Authentication required.",
  code: "sign_in_required"
});
const NOT_FOUND = Object.freeze({ error: "Not found.", code: "not_found" });
const NO_ACCESS = Object.freeze({
  error: "You do not have access to this BLAST request.",
  code: "no_access"
});

function signInRequired(request) {
  return jsonResponse({ ...SIGN_IN_REQUIRED }, 401, request);
}

function unavailable(request, message = "Authentication is unavailable.", code = "auth_unconfigured") {
  return jsonResponse({ error: message, code }, 503, request);
}

/** Map a requirePrincipal/requireHumanPrincipal result to a response or a principal. */
function mapIdentity(request, result) {
  if (!result) return { response: signInRequired(request) };
  if (result.error) {
    const response = authErrorResponse(request, result);
    return { response: response ?? unavailable(request) };
  }
  return { principal: result };
}

/** Any verified principal: human session or operator token. */
export async function authenticateBlast(request, env) {
  let result;
  try {
    result = await requirePrincipal(request, env);
  } catch {
    return { response: unavailable(request) };
  }
  return mapIdentity(request, result);
}

/**
 * Submission requires a verified HUMAN session: the shared operator token can
 * never grant consent or transmit a human's sequence to NCBI.
 */
export async function requireBlastHuman(request, env) {
  let result;
  try {
    result = await requireHumanPrincipal(request, env);
  } catch {
    return { response: unavailable(request) };
  }
  return mapIdentity(request, result);
}

/**
 * Authorize a RID before any stored result is read. Identity is checked first
 * so an anonymous probe gets the same answer for an unknown and a private RID.
 */
export async function authorizeBlastRequest(request, env, rid) {
  const identity = await authenticateBlast(request, env);
  if (identity.response) return { response: identity.response };
  const principal = identity.principal;

  if (!isValidRid(rid)) return { response: errorResponse("Invalid request ID.", 400, request) };

  const db = getDb(env);
  if (!db) {
    return { response: unavailable(request, "BLAST database binding is unavailable.", "db_unavailable") };
  }

  let owner;
  try {
    // Deliberately metadata-only: never select result_tsv or input_hash here.
    const row = await getRow(db, BLAST_SQL.selectOwnershipByRid, [rid]);
    owner = row?.owner ?? null;
  } catch {
    return { response: unavailable(request, "BLAST database is unavailable.", "db_unavailable") };
  }
  if (typeof owner !== "string" || !owner) {
    return { response: jsonResponse({ ...NOT_FOUND }, 404, request) };
  }

  const deny = () => ({ response: jsonResponse({ ...NO_ACCESS }, 403, request) });

  // Strict principal/owner kind separation: a human session never satisfies an
  // operator-owned row and the shared operator token never satisfies a human one.
  if (owner.startsWith("usr_")) {
    if (principal.kind !== "human" || principal.owner !== owner) return deny();
    return { allowed: true, owner };
  }
  if (owner.startsWith("owner_")) {
    if (principal.kind !== "operator") return deny();
    let actual;
    try {
      actual = await operatorOwner(env.AI_AGENT_TOKEN);
    } catch {
      return { response: unavailable(request) };
    }
    if (actual !== owner) return deny();
    return { allowed: true, owner };
  }
  return deny();
}
