// M7.16A LOCAL-ONLY runtime setup. Creates gitignored local config and secret
// files, applies every checked-in migration to an isolated on-disk D1 state and
// prints the exact dev-server command. No hosted resource is ever contacted.
//
//   node web-platform/scripts/m716-local-setup.mjs [isolated-state-dir]
//
// The isolated directory defaults to a sibling temp folder outside the repo.
// Every wrangler invocation below carries an explicit --local flag and the
// same isolated --persist-to directory.

import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stateDir = resolve(process.argv[2] ?? join(tmpdir(), "m716-local-state"));
const configPath = join(webRoot, "wrangler.local.toml");
const varsPath = join(webRoot, ".dev.vars");
const exampleConfig = readFileSync(join(webRoot, "wrangler.local.example.toml"), "utf8");

mkdirSync(stateDir, { recursive: true });

// Fresh local-only values. These files are gitignored; the secret is never
// printed. The generated id is a local identifier, not a hosted one.
const dbId = randomUUID();
const secret = randomBytes(32).toString("hex");
const operatorToken = `local-op-${randomBytes(16).toString("hex")}`;
writeFileSync(configPath,
  exampleConfig.replace("00000000-0000-4000-8000-000000000000", dbId), "utf8");
writeFileSync(varsPath,
  // AUTH_ENABLED lives only in wrangler.local.toml [vars]; keeping it here too
  // makes Wrangler warn about conflicting definitions. Only secrets go here.
  [
    `BETTER_AUTH_SECRET=${secret}`,
    `AI_AGENT_TOKEN=${operatorToken}`,
    ""
  ].join("\n"), "utf8");

const configName = "smart-bioinformatics-m716-local";
const migrations = readdirSync(join(webRoot, "migrations"))
  .filter((name) => name.endsWith(".sql"))
  .sort();
if (migrations.length === 0) throw new Error("No migrations found under web-platform/migrations");

const npx = process.platform === "win32" ? "npx.cmd" : "npx";
for (const migration of migrations) {
  const args = [
    "wrangler", "d1", "execute", configName,
    "--local", "--config", "wrangler.local.toml",
    "--persist-to", stateDir,
    "--file", join("migrations", migration)
  ];
  const result = spawnSync(npx, args, { cwd: webRoot, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`Migration ${migration} failed (exit ${result.status}):\n${result.stderr ?? result.stdout ?? ""}`);
  }
}

console.log("M7.16A local files created (gitignored): wrangler.local.toml, .dev.vars");
console.log(`Applied ${migrations.length} migrations to isolated state: ${stateDir}`);
console.log("Start the local Worker with:");
console.log(`  npx wrangler dev --local --config wrangler.local.toml --persist-to "${stateDir}" --port 8787`);
console.log("The operator token for local QA is read from .dev.vars at test time; it is not printed here.");
