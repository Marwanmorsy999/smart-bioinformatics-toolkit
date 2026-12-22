// Moves approved microbiome runs forward, one caller at a time.
//
// An open page and the scheduled follower both call advanceWithLease, so a run
// continues after its page is closed and no Galaxy job is submitted twice.
// The follower starts nothing: it only continues runs that /run stored after
// the researcher's approval and single-use consent.

import { getDb, jsonResponse, listRows, runStatement } from "../../_lib.js";
import { handleAdvance } from "./engine.js";

export const FOLLOW_CRON = "* * * * *";
const LEASE_MS = 3 * 60 * 1000;
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const RUNS_PER_TICK = 2;
const OPERATIONS_PER_RUN = 4;
const TICK_BUDGET_MS = 40_000;
// Operations that only wait for a Galaxy job; repeating them at once is useless.
const WAITING = new Set(["poll_current_job", "prepare_demux_import", "poll_biom_conversion", "classifier_wait"]);

export const FOLLOW_SQL = Object.freeze({
  claim: "UPDATE microbiome_runs SET advance_lease_ms = ? WHERE public_id = ? AND (advance_lease_ms IS NULL OR advance_lease_ms <= ?)",
  release: "UPDATE microbiome_runs SET advance_lease_ms = ? WHERE public_id = ? AND advance_lease_ms = ?",
  // Longest-waiting run first; the public demo is read-only.
  due: "SELECT r.public_id FROM microbiome_runs r JOIN microbiome_run_ownership o ON o.run_id = r.public_id "
    + "WHERE r.state = 'running' AND o.is_demo = 0 AND r.created_at > ? AND (r.advance_lease_ms IS NULL OR r.advance_lease_ms <= ?) "
    + "ORDER BY COALESCE(r.advance_lease_ms, 0) ASC LIMIT ?"
});

/** Do one operation of a run, unless another caller is already doing one. */
export async function advanceWithLease(request, env, runId, options = {}) {
  const db = getDb(env);
  const clock = options.clock ?? Date.now;
  const now = clock();
  const until = now + LEASE_MS;
  if (db && runId) {
    const claimed = await runStatement(db, FOLLOW_SQL.claim, [until, runId, now]);
    if (Number(claimed?.meta?.changes ?? 0) !== 1) {
      return jsonResponse({ workflow_type: "microbiome", run_id: runId, operation: null, status: "running",
        next_operation: null, reason: "advance_in_progress" }, 200, request);
    }
  }
  try {
    return await handleAdvance(request, env, options);
  } finally {
    if (db && runId) {
      // An unreleased lease simply expires.
      try { await runStatement(db, FOLLOW_SQL.release, [clock(), runId, until]); } catch { /* expires */ }
    }
  }
}

/** Continue the runs that are waiting for their next step. */
export async function followMicrobiomeRuns(env, options = {}) {
  const db = getDb(env);
  if (!db) return [];
  const clock = options.clock ?? Date.now;
  const started = clock();
  const due = await listRows(db, FOLLOW_SQL.due,
    [new Date(started - MAX_AGE_MS).toISOString(), started, RUNS_PER_TICK]);
  const report = [];
  for (const { public_id: runId } of due) {
    let operations = 0;
    let status = "running";
    while (operations < OPERATIONS_PER_RUN && clock() - started < TICK_BUDGET_MS) {
      const request = new Request("https://worker.internal/api/ai/workflows/microbiome/advance", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ run_id: runId, approved: true })
      });
      const response = await advanceWithLease(request, env, runId, options);
      const body = await response.json().catch(() => ({}));
      operations += 1;
      status = body.status ?? "unknown";
      if (!response.ok || status !== "running" || !body.operation || WAITING.has(body.next_operation)) break;
    }
    report.push({ run_id: runId, operations, status });
  }
  return report;
}
