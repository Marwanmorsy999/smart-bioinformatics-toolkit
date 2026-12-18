// GET /api/blast/history - recent submissions, never including query sequences.

import {
  errorResponse,
  HISTORY_LIMIT,
  isMock,
  jsonResponse,
  listRecent,
  preflightResponse,
  SQL as BLAST_SQL
} from "./_lib.js";
// Production defines only BLAST_DB; AI_DB is a test-only alias for the app
// tables, so getDb(env) falls back to BLAST_DB. Never swap the binding order.
import { getDb } from "../ai/_lib.js";
import { authenticateBlast } from "./ownership.js";

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return preflightResponse(request);
  if (request.method !== "GET") {
    return errorResponse("Method not allowed. Use GET.", 405, request, { Allow: "GET, OPTIONS" });
  }
  const gate = await authenticateBlast(request, env);
  if (!gate.principal) return jsonResponse({ submissions: [], count: 0, mock: isMock(env) }, 200, request);
  return handleHistory(request, env, { owner: gate.principal.owner });
}

export async function handleHistory(request, env, { limit = HISTORY_LIMIT, owner = null } = {}) {
  const db = getDb(env);
  if (!db) return errorResponse("BLAST database binding is unavailable.", 503, request);
  const parsedLimit = Number(limit);
  const safeLimit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), HISTORY_LIMIT) : HISTORY_LIMIT;
  let rows;
  try {
    // The owner predicate is evaluated by D1 before ORDER/LIMIT, so a caller
    // only ever sees its own submissions. Direct-call tests without an owner
    // keep the legacy unscoped list.
    rows = owner !== null && owner !== undefined
      ? (await db.prepare(BLAST_SQL.selectRecentForOwner).bind(owner, safeLimit).all()).results ?? []
      : await listRecent(db, safeLimit);
  } catch {
    return errorResponse("BLAST database is unavailable.", 503, request);
  }
  return jsonResponse({ submissions: rows, count: rows.length, mock: isMock(env) }, 200, request);
}
