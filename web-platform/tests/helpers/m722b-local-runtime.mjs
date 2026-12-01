// M7.22B E2E-only local runtime helper. NOT product code.
// Starts an ISOLATED Worker + QA evidence shim on dedicated ports so other
// agents' wrangler processes cannot shadow them. Every write stays in
// gitignored local config / an isolated --persist-to directory; no hosted
// resource is contacted and no provider is enabled.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const WEB_ROOT = resolve(HERE, "..", "..");
export const REPO_ROOT = resolve(WEB_ROOT, "..");
export const WORKER_PORT = process.env.M722B_WORKER_PORT ?? "8797";
export const SHIM_PORT = process.env.M722B_SHIM_PORT ?? "8747";
export const BASE = `http://127.0.0.1:${SHIM_PORT}`;
export const WORKER = `http://127.0.0.1:${WORKER_PORT}`;
export const STATE_DIR = resolve(process.env.M722B_STATE_DIR
  ?? (existsSync("D:/DevCache/Temp") ? "D:/DevCache/Temp/m722b-e2e-state" : join(tmpdir(), "m722b-e2e-state")));

async function probe(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return { ok: true, status: response.status, text: (await response.text()).slice(0, 200) };
  } catch { return { ok: false }; }
}

async function waitFor(url, child, label, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await probe(url)).ok) return;
    if (child && child.exitCode !== null) throw new Error(`${label} exited with code ${child.exitCode}`);
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`${label} did not become ready at ${url}`);
}

function findWranglerJs() {
  const candidates = [join(WEB_ROOT, "node_modules", "wrangler", "bin", "wrangler.js")];
  const caches = [
    process.env.npm_config_cache,
    join(process.env.LOCALAPPDATA ?? "", "npm-cache"),
    join(homedir(), ".npm")
  ].filter(Boolean);
  for (const cache of caches) {
    const npxDir = join(cache, "_npx");
    if (!existsSync(npxDir)) continue;
    for (const entry of readdirSync(npxDir)) {
      candidates.push(join(npxDir, entry, "node_modules", "wrangler", "bin", "wrangler.js"));
    }
  }
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error("Wrangler JS entry point not found; install wrangler locally or set npm_config_cache.");
  return found;
}

function writeLocalConfig() {
  mkdirSync(STATE_DIR, { recursive: true });
  const template = readFileSync(join(WEB_ROOT, "wrangler.local.example.toml"), "utf8");
  // Reuse the existing local UUID: a new one creates a NEW D1 sqlite file and
  // would leave the genuine evidence seed in an unused database.
  const configPath = join(WEB_ROOT, "wrangler.local.toml");
  const previous = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const existingId = previous.match(/database_id\s*=\s*"([0-9a-f-]{36})"/i)?.[1];
  const config = template
    .replace("00000000-0000-4000-8000-000000000000", existingId ?? randomUUID())
    .replace("http://127.0.0.1:8787", `http://127.0.0.1:${WORKER_PORT}`);
  writeFileSync(join(WEB_ROOT, "wrangler.local.toml"), config, "utf8");
  writeFileSync(join(WEB_ROOT, ".dev.vars"), [
    `BETTER_AUTH_SECRET=${randomBytes(32).toString("hex")}`,
    `AI_AGENT_TOKEN=local-op-${randomBytes(16).toString("hex")}`,
    ""
  ].join("\n"), "utf8");
}

function applyMigrations(wranglerJs) {
  const migrations = readdirSync(join(WEB_ROOT, "migrations")).filter((name) => name.endsWith(".sql")).sort();
  for (const migration of migrations) {
    const result = spawnSync(process.execPath, [
      wranglerJs, "d1", "execute", "smart-bioinformatics-m716-local",
      "--local", "--config", "wrangler.local.toml",
      "--persist-to", STATE_DIR,
      "--file", join("migrations", migration)
    ], { cwd: WEB_ROOT, encoding: "utf8" });
    if (result.status !== 0) {
      // Re-running against an already-migrated isolated DB is normal. The
      // migrations are additive; an already-applied column/table is not a
      // genuine failure. Every other error is fatal and reported verbatim.
      const output = `${result.stderr ?? ""}${result.stdout ?? ""}`;
      if (/duplicate column name|already exists/i.test(output)) continue;
      throw new Error(`Migration ${migration} failed (exit ${result.status}): ${output}`);
    }
  }
  return migrations.length;
}

// Seed a VERBATIM MINIMAL SUBSET of the genuine stored M7.14.3 snapshot into
// isolated local D1 through wrangler's own D1 tooling, so the in-process
// /api/assistant/interpret reader sees real stored fields. Values are copied
// from the snapshot; nothing is computed, invented or submitted. Keeping the
// subset small avoids SQLite's single-statement size limit.
function seedGenuineResult(wranglerJs) {
  const snapshot = JSON.parse(readFileSync(join(REPO_ROOT, "docs", "preview", "m715-result-snapshot.json"), "utf8"));
  const genuine = {
    workflow_type: snapshot.workflow_type,
    run_id: snapshot.run_id,
    plan_id: snapshot.plan_id,
    status: snapshot.status,
    execution_mode: snapshot.execution_mode,
    asv: {
      sample_count: snapshot.asv.sample_count,
      feature_count: snapshot.asv.feature_count,
      total_assignable_reads: snapshot.asv.total_assignable_reads,
      rep_seq_count: snapshot.asv.rep_seq_count
    },
    alpha: {
      samples: (snapshot.alpha.samples ?? []).slice(0, 3).map((sample) => ({
        sample_id: sample.sample_id, shannon: sample.shannon,
        observed_features: sample.observed_features, faith_pd: sample.faith_pd ?? null
      }))
    },
    beta: { metric: snapshot.beta.metric, samples: snapshot.beta.samples },
    pcoa: { variance_explained: snapshot.pcoa.variance_explained },
    taxonomy: { by_feature: Object.fromEntries(Object.entries(snapshot.taxonomy.by_feature).slice(0, 3)) },
    integrity: { valid: snapshot.integrity.valid },
    input: { mode: snapshot.input.mode },
    limitations: (snapshot.limitations ?? []).slice(0, 3)
  };
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const sql = "INSERT OR REPLACE INTO microbiome_runs "
    + "(public_id,input_sha256,metadata_sha256,state,plan_id,run_id,state_json,result_json,created_at,completed_at) VALUES ("
    + [quote(snapshot.run_id), quote(snapshot.input_sha256), quote(snapshot.metadata_sha256),
      quote(snapshot.status), quote(snapshot.plan_id), "NULL", "NULL",
      quote(JSON.stringify(genuine)), quote("2026-11-30T00:00:00.000Z"), "NULL"].join(",") + ");";
  const seedFile = join(STATE_DIR, "m722b-genuine-result-seed.sql");
  writeFileSync(seedFile, sql, "utf8");
  const result = spawnSync(process.execPath, [
    wranglerJs, "d1", "execute", "smart-bioinformatics-m716-local",
    "--local", "--config", "wrangler.local.toml", "--persist-to", STATE_DIR,
    "--file", seedFile
  ], { cwd: WEB_ROOT, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`Genuine result seed failed (exit ${result.status}): ${result.stderr || result.stdout}`);
  }
  return true;
}

export async function ensureRuntime() {
  const started = { worker: false, shim: false, migrations: 0, seeded: false };
  const children = [];
  // Fingerprint: the M7.22b route must exist. A 404 "API route not found" means
  // another worktree's older Worker is bound to the port; fail loudly instead
  // of silently testing the wrong build.
  const fingerprint = await probe(`${WORKER}/api/workflow`);
  if (fingerprint.ok && fingerprint.status === 401) {
    console.log(`M7.22B: reusing verified Worker on ${WORKER}`);
    if (!process.env.M722B_SKIP_SEED) started.seeded = seedGenuineResult(findWranglerJs());
  } else if (fingerprint.ok && fingerprint.status === 404) {
    throw new Error(`Port ${WORKER_PORT} is served by a Worker without /api/workflow (${fingerprint.text}). ` +
      "Stop it or set M722B_WORKER_PORT to a free port.");
  } else {
    const wranglerJs = findWranglerJs();
    writeLocalConfig();
    started.migrations = applyMigrations(wranglerJs);
    if (!process.env.M722B_SKIP_SEED) started.seeded = seedGenuineResult(wranglerJs);
    const child = spawn(process.execPath, [
      wranglerJs, "dev", "--local", "--config", "wrangler.local.toml",
      "--persist-to", STATE_DIR, "--port", WORKER_PORT
    ], { cwd: WEB_ROOT, stdio: "ignore" });
    children.push(child);
    started.worker = true;
    await waitFor(`${WORKER}/api/auth/get-session`, child, "wrangler dev");
    const check = await probe(`${WORKER}/api/workflow`);
    if (check.status !== 401) throw new Error(`Worker fingerprint failed after startup: ${check.status} ${check.text}`);
  }

  const shimFingerprint = await probe(`${BASE}/api/ai/workflows/microbiome/result?run_id=job_a8817e35d7534d98`);
  const shimIsOurs = shimFingerprint.ok && shimFingerprint.text.includes("job_a8817e35d7534d98");
  if (!shimIsOurs) {
    const child = spawn(process.execPath, [
      join(HERE, "m722b-qa-shim.mjs"), SHIM_PORT, WORKER_PORT
    ], { cwd: WEB_ROOT, stdio: "ignore" });
    children.push(child);
    started.shim = true;
    await waitFor(`${BASE}/api/auth/get-session`, child, "M7.22B QA evidence shim", 30000);
  }
  return {
    base: BASE,
    worker: WORKER,
    started,
    cleanup() {
      for (const child of children) { try { child.kill(); } catch { /* already gone */ } }
    }
  };
}
