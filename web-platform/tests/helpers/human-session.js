// Shared Better Auth test fixture for human-only provider egress endpoints.
// Uses an isolated in-memory SQLite database and never calls a real provider.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuth } from "../../functions/api/auth/config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sessions = new WeakMap();

export async function humanSession(env, {
  origin = "https://human-session.test",
  label = "offline-human"
} = {}) {
  const scope = env.AI_DB && typeof env.AI_DB === "object" ? env.AI_DB : env;
  let cached = sessions.get(scope);
  if (cached) {
    env.BLAST_DB = cached.authDb;
    env.AUTH_ENABLED = "true";
    env.BETTER_AUTH_SECRET = cached.secret;
    env.__testHumanOwner = cached.owner;
    env.__testBindHumanOwner?.(cached.owner);
    return cached;
  }

  // Better Auth uses its own SQLite/D1 binding, separate from the fake
  // application D1 used by the provider workflow unit tests.
  const authDb = new DatabaseSync(":memory:");
  const migrations = readdirSync(path.join(ROOT, "migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const migration of migrations) {
    authDb.exec(readFileSync(path.join(ROOT, "migrations", migration), "utf8"));
  }
  env.BLAST_DB = authDb;
  env.AUTH_ENABLED = "true";
  env.BETTER_AUTH_SECRET = env.BETTER_AUTH_SECRET || randomBytes(32).toString("hex");

  const auth = createAuth(env, { baseURL: origin });
  const email = `${label}-${randomBytes(6).toString("hex")}@example.invalid`;
  const response = await auth.handler(new Request(`${origin}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({
      name: label,
      email,
      password: `Pw!${randomBytes(16).toString("hex")}`
    })
  }));
  assert.equal(response.status, 200, await response.text());

  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie, "Better Auth signup must issue a session cookie");
  const cookie = setCookie.split(";")[0];
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
  assert.ok(session?.user?.id, "test fixture must resolve a server-side session");

  cached = {
    cookie,
    userId: String(session.user.id),
    owner: `usr_${session.user.id}`,
    authDb,
    secret: env.BETTER_AUTH_SECRET
  };
  sessions.set(scope, cached);
  env.__testHumanOwner = cached.owner;
  env.__testBindHumanOwner?.(cached.owner);
  return cached;
}

export function humanHeaders(session) {
  return { cookie: session.cookie };
}

export async function attachHumanSession(env, request, options = {}) {
  const session = await humanSession(env, options);
  const headers = new Headers(request.headers);
  headers.set("cookie", session.cookie);
  return new Request(request, { headers });
}
