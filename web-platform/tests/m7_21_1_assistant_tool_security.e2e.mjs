// M7.21.1 LOCAL-ONLY E2E — real HTTP, real Better Auth sessions, real local D1.
// The Worker runs with wrangler dev --local against a disposable --persist-to
// directory. No provider is enabled, no secret value is printed and no external
// host is contacted. Fixture rows are synthetic and explicitly labelled.
import assert from "node:assert/strict";
import { spawn, execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const WEB = resolve(".");
const STATE = resolve("D:/DevCache/Temp/m7211-sec-state");
const PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = "smart-bioinformatics-m716-local";
const RUN_A = "job_a111111111111111";
const UNKNOWN = "job_ffffffffffffffff";
const SENTINEL = "M7211_E2E_SYNTHETIC_PRIVATE_SENTINEL_c9f4";
const SAMPLE_COUNT = 71337; // synthetic fixture value, not a scientific result
const PROJ = "proj_a111111111111111";
const DS = "ds_a111111111111111";
const REQ = "req_a111111111111111";
const PLAN = "plan_a111111111111111";
const ISO = "2026-11-30T00:00:00.000Z";

rmSync(STATE, { recursive: true, force: true }); // disposable, fresh evidence state
mkdirSync(STATE, { recursive: true });
const secret = randomBytes(32).toString("hex");
const agentToken = randomBytes(24).toString("hex");
const databaseId = "00000000-0000-4000-8000-000000000000";
const localConfig = join(WEB, "wrangler.local.toml");
const localVars = join(WEB, ".dev.vars");
const previousConfig = existsSync(localConfig) ? readFileSync(localConfig, "utf8") : null;
const previousVars = existsSync(localVars) ? readFileSync(localVars, "utf8") : null;

writeFileSync(localConfig, `# M7.21.1 disposable local-only config.\nname = "${DB}"\nmain = "worker.js"\ncompatibility_date = "2026-11-22"\nassets = { directory = "./public", binding = "ASSETS", run_worker_first = true }\n\n[vars]\nAUTH_ENABLED = "true"\nGALAXY_ENABLED = "false"\nSMARTSBIO_ENABLED = "false"\nNINEROUTER_ENABLED = "false"\nBETTER_AUTH_BASE_URL = "${BASE}"\n\n[[d1_databases]]\nbinding = "BLAST_DB"\ndatabase_name = "${DB}"\ndatabase_id = "${databaseId}"\n`);
writeFileSync(localVars, `BETTER_AUTH_SECRET=${secret}\nAI_AGENT_TOKEN=${agentToken}\n`);

function wrangler(args) {
  const command = `npx --no-install wrangler ${args}`;
  execSync(command, { cwd: WEB, stdio: "pipe", maxBuffer: 8 * 1024 * 1024 });
}

let child;
const results = [];
function pass(label) { results.push({ label }); console.log(`PASS ${label}`); }

async function reachable() {
  try {
    const response = await fetch(`${BASE}/api/auth/get-session`, { signal: AbortSignal.timeout(1200) });
    return response.status > 0;
  } catch { return false; }
}

async function signUp(label) {
  const stamp = `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
  const response = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ name: label, email: `${label}-${stamp}@example.test`,
      password: `SyntheticPassw0rd!${stamp}` })
  });
  assert.equal(response.status, 200, `sign-up ${label}: ${await response.clone().text()}`);
  const cookie = String(response.headers.get("set-cookie") ?? "").split(";")[0];
  assert.ok(cookie, `no session cookie for ${label}`);
  const session = await (await fetch(`${BASE}/api/auth/get-session`, { headers: { cookie } })).json();
  assert.ok(session?.user?.id, `no verified session for ${label}`);
  return { cookie, owner: `usr_${session.user.id}` };
}

async function api(path, { method = "GET", body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${BASE}${path}`, init);
  return { status: response.status, text: await response.text(), response };
}

try {
  // Migrations are replayed with real Wrangler, in sorted order, LOCAL only.
  const names = (await import("node:fs")).readdirSync(join(WEB, "migrations"))
    .filter((name) => name.endsWith(".sql")).sort();
  for (const name of names) {
    wrangler(`d1 execute ${DB} --local --config wrangler.local.toml --persist-to "${STATE}" --file "migrations/${name}"`);
  }
  pass(`applied ${names.length} migrations to the disposable local D1`);

  child = spawn("npx", ["--no-install", "wrangler", "dev", "--local", "--config", "wrangler.local.toml",
    "--persist-to", STATE, "--port", String(PORT), "--ip", "127.0.0.1"], {
    cwd: WEB, shell: process.platform === "win32", stdio: "ignore"
  });
  let ready = false;
  for (let attempt = 0; attempt < 90 && !ready; attempt += 1) {
    await new Promise((done) => setTimeout(done, 400));
    ready = await reachable();
  }
  assert.ok(ready, "local Worker did not start");
  pass("real local Worker started (AUTH_ENABLED=true, all provider flags false)");

  const ownerA = await signUp("m7211-e2e-owner-a");
  const ownerB = await signUp("m7211-e2e-owner-b");
  assert.notEqual(ownerA.owner, ownerB.owner);
  pass("two real Better Auth researcher sessions created over HTTP");

  const sqlPath = join(STATE, "m7211-seed.sql");
  const q = (value) => `'${String(value).replace(/'/g, "''")}'`;
  writeFileSync(sqlPath, [
    `INSERT INTO projects (public_id,name,owner,settings_json,created_at) VALUES (${q(PROJ)},${q("Synthetic owner A project")},${q(ownerA.owner)},'{}',${q(ISO)});`,
    `INSERT INTO datasets (public_id,project_id,filename,sha256,size_bytes,mime,storage_ref,fasta_text,created_at,owner,is_demo) VALUES (${q(DS)},${q(PROJ)},'synthetic.fasta',${q("f".repeat(64))},10,'text/plain','r2://synthetic',${q(">synthetic\nACGT")},${q(ISO)},${q(ownerA.owner)},0);`,
    `INSERT INTO ai_requests (public_id,project_id,dataset_id,raw_text,inferred_intent,confidence,created_at) VALUES (${q(REQ)},${q(PROJ)},${q(DS)},'synthetic','annotation',1,${q(ISO)});`,
    `INSERT INTO plans (public_id,request_id,version,plan_json,created_at) VALUES (${q(PLAN)},${q(REQ)},1,'{"synthetic":true}',${q(ISO)});`,
    `INSERT INTO microbiome_runs (public_id,input_sha256,metadata_sha256,state,plan_id,run_id,state_json,result_json,created_at,completed_at) VALUES (${q(RUN_A)},${q("1".repeat(64))},${q("2".repeat(64))},'succeeded',${q(PLAN)},NULL,'{}',${q(JSON.stringify({ workflow_type: "microbiome", asv: { sample_count: SAMPLE_COUNT }, synthetic_marker: SENTINEL }))},${q(ISO)},${q(ISO)});`,
    `INSERT INTO microbiome_run_ownership (run_id,owner,project_id,is_demo) VALUES (${q(RUN_A)},${q(ownerA.owner)},${q(PROJ)},0);`
  ].join("\n"));
  wrangler(`d1 execute ${DB} --local --config wrangler.local.toml --persist-to "${STATE}" --file "${sqlPath}"`);
  pass("genuine D1 fixture rows seeded for the verified owner");

  const anonymous = await api("/api/assistant/chat", { method: "POST", body: { message: "read my result" } });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.text, /sign_in_required/);
  assert.equal(anonymous.text.includes(SENTINEL), false);
  pass("anonymous chat -> 401 sign_in_required, no result data");

  const operatorOnly = await api("/api/assistant/chat", { method: "POST", body: { message: "hi" },
    headers: { "X-Agent-Token": agentToken } });
  assert.equal(operatorOnly.status, 401);
  pass("operator-token-only chat -> 401 (token is not a human session)");

  for (const [label, session] of [["owner A", ownerA], ["owner B", ownerB]]) {
    const response = await api("/api/assistant/chat", { method: "POST", body: { message: "hello" },
      headers: { cookie: session.cookie } });
    assert.equal(response.status, 503, `${label}: ${response.text}`);
    assert.match(response.text, /no_enabled_llm_provider/);
    assert.equal(response.text.includes(SENTINEL), false);
    pass(`${label} chat -> truthful 503 with no provider enabled and no reply`);
  }

  const probe = async (runId, headers = {}) => api("/api/assistant/interpret", {
    method: "POST", body: { run_id: runId }, headers
  });
  const anonPrivate = await probe(RUN_A);
  const anonUnknown = await probe(UNKNOWN);
  assert.equal(anonPrivate.status, 401);
  assert.equal(anonUnknown.status, 401);
  assert.equal(anonPrivate.text, anonUnknown.text);
  assert.equal(anonPrivate.text.includes(String(SAMPLE_COUNT)), false);
  pass("anonymous /interpret: private and unknown ids are byte-identical 401 (no oracle)");

  const ownerRead = await probe(RUN_A, { cookie: ownerA.cookie });
  assert.equal(ownerRead.status, 200);
  assert.ok(ownerRead.text.includes("asv.sample_count"), "owner must see the genuine stored field");
  assert.ok(ownerRead.text.includes(String(SAMPLE_COUNT)), "owner must see the genuine stored synthetic value");
  assert.equal(ownerRead.text.includes(SENTINEL), false); // only allowlisted fields are surfaced
  pass("verified owner /interpret reads their own genuine stored fixture value");

  const crossRead = await probe(RUN_A, { cookie: ownerB.cookie });
  assert.equal(crossRead.status, 403);
  assert.match(crossRead.text, /no_access/);
  assert.equal(crossRead.text.includes(SENTINEL), false);
  assert.equal(crossRead.text.includes(String(SAMPLE_COUNT)), false);
  assert.equal(crossRead.text.includes("asv.sample_count"), false);
  pass("cross-owner /interpret -> 403 no_access with zero private fixture values");

  const discovery = await api("/api/providers");
  assert.equal(discovery.status, 200);
  assert.ok(discovery.text.includes("Public capability view"));
  assert.equal(discovery.text.includes(secret), false);
  assert.equal(discovery.text.includes("discovered_at"), false);
  const discoveryBody = JSON.parse(discovery.text);
  for (const provider of discoveryBody.providers ?? []) {
    assert.equal(Object.hasOwn(provider, "enabled"), false);
    assert.equal(provider.availability, "unknown");
  }
  pass("anonymous provider discovery -> static safe catalog, no enabled-state, secrets or live metadata");

  const disabledProbe = await api("/api/providers/galaxy"); // GALAXY_ENABLED=false locally
  assert.equal(disabledProbe.status, 200);
  assert.equal(disabledProbe.text.includes("feature_flag_disabled"), false);
  assert.equal(disabledProbe.text.includes("enabled"), false);
  pass("anonymous disabled-provider probe -> neutral 200, no enabled-state or 403 detail");

  const statusAnon = await api("/api/assistant/status");
  const statusBody = JSON.parse(statusAnon.text);
  // Locally the flag IS off, so the disabled-provider reason is truthful here.
  // The human_session_required notice for an enabled provider is unit-tested.
  assert.equal(statusBody.reason, "no_enabled_llm_provider");
  pass("anonymous assistant status with disabled flag -> truthful unavailable payload");

  const orchAnon = await api("/api/assistant/orchestration/status");
  assert.equal(orchAnon.status, 200);
  const orchBody = JSON.parse(orchAnon.text);
  assert.equal(orchBody.available, false);
  assert.equal(orchBody.reason, "human_session_required");
  pass("anonymous orchestration status -> deterministic neutral payload, no provider discovery");

  const orchOwner = await api("/api/assistant/orchestration/status", { headers: { cookie: ownerA.cookie } });
  assert.equal(orchOwner.status, 200);
  assert.equal(JSON.parse(orchOwner.text).reason, "no_enabled_llm_provider");
  pass("verified-human orchestration status -> truthful disabled reason with no provider call");

  console.log(`M7.21.1 E2E: ${results.length} PASS / 0 FAIL (local-only, no provider activation)`);
} finally {
  if (child) {
    try {
      if (process.platform === "win32") execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: "ignore" });
      else child.kill();
    } catch { /* already gone */ }
  }
  if (previousConfig === null) {
    try { (await import("node:fs")).unlinkSync(localConfig); } catch { /* absent */ }
  } else writeFileSync(localConfig, previousConfig);
  if (previousVars === null) {
    try { (await import("node:fs")).unlinkSync(localVars); } catch { /* absent */ }
  } else writeFileSync(localVars, previousVars);
}
