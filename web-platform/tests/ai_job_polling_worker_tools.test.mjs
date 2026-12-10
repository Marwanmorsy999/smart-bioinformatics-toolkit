import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { handlePollJobs } from "../functions/api/ai/jobs/index.js";
import { WORKER_TOOLS } from "../functions/api/ai/registry.js";

const TOKEN = "worker-polling-regression-token";
const NOW = Date.parse("2026-12-10T12:00:00.000Z");

function makeD1() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      public_id TEXT NOT NULL UNIQUE,
      plan_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      status TEXT NOT NULL,
      tool_id TEXT NOT NULL,
      params_json TEXT NOT NULL,
      inputs_json TEXT NOT NULL,
      consent_json TEXT NOT NULL,
      backend TEXT NOT NULL,
      agent_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      timeout_s INTEGER,
      execution_mode TEXT NOT NULL DEFAULT 'real',
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      result_json TEXT,
      validation_json TEXT,
      explanation_json TEXT,
      provenance_json TEXT,
      report_json TEXT
    );
    CREATE TABLE agent_heartbeats (
      agent_id TEXT PRIMARY KEY,
      last_seen_at TEXT NOT NULL,
      last_job_count INTEGER NOT NULL
    );
    CREATE TABLE audit_events (
      public_id TEXT PRIMARY KEY,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      timestamp TEXT NOT NULL
    );
  `);
  const db = {
    prepare(sql) {
      const statement = { values: [], bind(...values) { statement.values = values; return statement; } };
      statement.all = async () => ({ results: raw.prepare(sql).all(...statement.values) });
      statement.run = async () => {
        const result = raw.prepare(sql).run(...statement.values);
        return { success: true, meta: { changes: Number(result.changes ?? 0) } };
      };
      return statement;
    }
  };
  return { raw, db };
}

function insertQueuedJob(raw, id, toolId, createdAt, backend = "local-python") {
  raw.prepare(`
    INSERT INTO jobs (
      public_id, plan_id, step_id, status, tool_id, params_json, inputs_json,
      consent_json, backend, agent_id, attempts, timeout_s, execution_mode,
      created_at, started_at, finished_at
    ) VALUES (?, ?, ?, 'queued', ?, '{}', '{}', '{"granted":true}', ?, NULL, 0, 60, 'real', ?, NULL, NULL)
  `).run(id, "plan_polling_test", `step_${id}`, toolId, backend, createdAt);
}

test("local-agent polling excludes every Worker-owned capability before applying queue limit", async () => {
  assert.ok(WORKER_TOOLS.length > 0, "the Worker registry must identify Worker-executed capabilities");
  const { raw, db } = makeD1();
  WORKER_TOOLS.forEach((tool, index) => {
    insertQueuedJob(raw, `job_worker_${String(index).padStart(4,"0")}`, tool.id,
      new Date(NOW + index).toISOString(), tool.backend);
  });
  insertQueuedJob(raw, "job_local_000000000001", "test.local-agent-capability",
    new Date(NOW + 60_000).toISOString());

  const request = new Request("https://staging.example.test/api/ai/jobs?limit=1", {
    method: "GET",
    headers: { "X-Agent-Token": TOKEN }
  });
  const response = await handlePollJobs(request, {
    AI_DB: db,
    AI_AGENT_TOKEN: TOKEN,
    AI_EXECUTION_MODE: "real"
  }, { now: NOW });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.jobs.length, 1);
  assert.equal(body.jobs[0].id, "job_local_000000000001");
  assert.equal(body.jobs[0].tool_id, "test.local-agent-capability");
  assert.equal(body.jobs[0].status, "running");

  const workers = raw.prepare("SELECT public_id, status, agent_id, attempts FROM jobs WHERE tool_id IN (" +
    WORKER_TOOLS.map(() => "?").join(",") + ") ORDER BY created_at ASC").all(...WORKER_TOOLS.map((tool) => tool.id));
  assert.equal(workers.length, WORKER_TOOLS.length);
  for (const worker of workers) {
    assert.equal(worker.status, "queued", `${worker.public_id} must remain queued for its Worker executor`);
    assert.equal(worker.agent_id, null);
    assert.equal(worker.attempts, 0);
  }
});
