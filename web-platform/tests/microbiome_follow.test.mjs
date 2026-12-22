// Offline: approved runs move on without a page, one caller at a time.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { SQL } from "../functions/api/ai/_lib.js";
import { advanceWithLease, FOLLOW_CRON, followMicrobiomeRuns } from "../functions/api/ai/workflows/microbiome/follow.js";
import { scheduled } from "../worker.js";

const DIR = new URL("../migrations/", import.meta.url);
function database() {
  const raw = new DatabaseSync(":memory:");
  for (const file of readdirSync(DIR).filter((name) => name.endsWith(".sql")).sort()) raw.exec(readFileSync(new URL(file, DIR), "utf8"));
  const db = { prepare(sql) {
    const statement = raw.prepare(sql);
    let values = [];
    return { bind(...bound) { values = bound; return this; },
      async all() { return { success: true, results: statement.all(...values) }; },
      async run() { return { success: true, meta: { changes: Number(statement.run(...values).changes) } }; } };
  } };
  const add = (id, { state = "running", created = new Date().toISOString(), demo = 0 } = {}) => {
    raw.prepare(SQL.insertMicrobiomeRun).run(id, "i", "m", state, null, id, JSON.stringify({ workflow_type: "microbiome", status: state, steps: {}, errors: [] }), null, created, null);
    raw.prepare(SQL.insertMicrobiomeOwnership).run(id, "public", null, demo);
  };
  return { raw, db, add, lease: (id) => raw.prepare("SELECT advance_lease_ms AS v FROM microbiome_runs WHERE public_id = ?").get(id).v,
    state: (id) => JSON.parse(raw.prepare("SELECT state_json AS v FROM microbiome_runs WHERE public_id = ?").get(id).v) };
}
const request = (id) => new Request("https://worker.test/advance", { method: "POST", body: JSON.stringify({ run_id: id, approved: true }) });
const offline = { GALAXY_ENABLED: "true", GALAXY_BASE_URL: "https://galaxy.test", GALAXY_API_KEY: "k",
  FETCH_IMPL: async () => new Response("{}", { status: 503 }) };

test("two callers never advance one run at the same time, and a lost caller's hold expires", async () => {
  const { db, raw, add, lease } = database();
  add("job_1");
  raw.prepare("UPDATE microbiome_runs SET advance_lease_ms = 1000 WHERE public_id = 'job_1'").run();
  const blocked = await (await advanceWithLease(request("job_1"), { BLAST_DB: db }, "job_1", { clock: () => 900 })).json();
  assert.equal(blocked.reason, "advance_in_progress");
  assert.equal(lease("job_1"), 1000);
  const allowed = await (await advanceWithLease(request("job_1"), { ...offline, BLAST_DB: db }, "job_1", { clock: () => 1001, sleep: async () => {} })).json();
  assert.notEqual(allowed.reason, "advance_in_progress");
  assert.equal(lease("job_1"), 1001);
});

test("the follower continues only recent, unfinished, non-demo runs", async () => {
  const { db, add } = database();
  add("job_new");
  add("job_done", { state: "succeeded" });
  add("job_failed", { state: "failed" });
  add("job_demo", { demo: 1 });
  add("job_old", { created: "2020-01-01T00:00:00.000Z" });
  const report = await followMicrobiomeRuns({ ...offline, BLAST_DB: db }, { sleep: async () => {} });
  assert.deepEqual(report.map((item) => item.run_id), ["job_new"]);
});

test("a repeated failure is stored once, not once per minute", async () => {
  const { db, raw, add, state } = database();
  add("job_1");
  const env = { ...offline, BLAST_DB: db, GALAXY_ENABLED: "false" };
  for (let tick = 0; tick < 3; tick += 1) {
    raw.prepare("UPDATE microbiome_runs SET advance_lease_ms = NULL").run();
    await followMicrobiomeRuns(env, { sleep: async () => {} });
  }
  assert.ok(state("job_1").errors.length <= 1, JSON.stringify(state("job_1").errors));
});

test("the minute trigger never reaches the one-time BLAST reconciliation", async () => {
  await scheduled({ cron: FOLLOW_CRON }, { ENVIRONMENT: "staging", BLAST_DB: database().db }, {});
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.ok(toml.includes(`[env.staging.triggers]\ncrons = ["${FOLLOW_CRON}"]`));
  assert.doesNotMatch(toml, /^\[triggers\]/m);
});
