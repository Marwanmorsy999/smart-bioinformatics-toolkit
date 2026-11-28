-- M7.15 identity foundation (ported from M7.5-B1 0012_identity.sql, renumbered
-- to 0014 because 0012_protein.sql / 0013_microbiome.sql already exist in this
-- repo). ADDITIVE ONLY: no DROP, no ALTER TABLE, no REPLACE, no DELETE, no
-- rewrite of existing rows. Nothing below touches projects, datasets,
-- workspace_runs or any other pre-existing table. No secrets.
--
-- Source of the four core tables/columns/indexes below: Better Auth 1.7.28
-- generated DDL (kysely/sqlite) converted verbatim to CREATE [TABLE|INDEX]
-- IF NOT EXISTS; column names, types (including `date`), FKs and index
-- names/columns are unchanged.
--
-- Better Auth's built-in rate limiting is DISABLED (rateLimit.enabled=false),
-- so no rate-limit table is generated or created here.
--
-- No owner column is added anywhere here: operator-owned rows keep using the
-- existing X-Agent-Token-derived owner values; human ownership uses
-- `usr_<userId>`. Ownership columns are added additively in 0015.

-- ------------------------------------------------- Better Auth core (1.7.28)
CREATE TABLE IF NOT EXISTS "user" (
  "id" text not null primary key,
  "name" text not null,
  "email" text not null unique,
  "emailVerified" integer not null,
  "image" text,
  "createdAt" date not null,
  "updatedAt" date not null
);

CREATE TABLE IF NOT EXISTS "session" (
  "id" text not null primary key,
  "expiresAt" date not null,
  "token" text not null unique,
  "createdAt" date not null,
  "updatedAt" date not null,
  "ipAddress" text,
  "userAgent" text,
  "userId" text not null references "user" ("id") on delete cascade
);

CREATE TABLE IF NOT EXISTS "account" (
  "id" text not null primary key,
  "accountId" text not null,
  "providerId" text not null,
  "userId" text not null references "user" ("id") on delete cascade,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" date,
  "refreshTokenExpiresAt" date,
  "scope" text,
  "password" text,
  "createdAt" date not null,
  "updatedAt" date not null
);

CREATE TABLE IF NOT EXISTS "verification" (
  "id" text not null primary key,
  "identifier" text not null,
  "value" text not null,
  "expiresAt" date not null,
  "createdAt" date not null,
  "updatedAt" date not null
);

CREATE INDEX IF NOT EXISTS "session_userId_idx" on "session" ("userId");
CREATE INDEX IF NOT EXISTS "account_userId_idx" on "account" ("userId");
CREATE INDEX IF NOT EXISTS "verification_identifier_idx" on "verification" ("identifier");

-- ----------------------------------------- application-owned (NOT Better Auth)
-- M7.5-A design requires an explicit (issuer, subject) -> internal_user_id
-- mapping. Better Auth's account table already carries (providerId, accountId);
-- this row records the OIDC issuer/subject explicitly without changing Better
-- Auth or enabling plugins/OAuth. Separate, additive, application-owned table:
-- Better Auth's schema validator only inspects its own tables, so this table
-- cannot cause a schema mismatch. No rows are written by this migration.
-- `internal_user_id` stores the Better Auth user id (wrapped as `usr_<id>`).
CREATE TABLE IF NOT EXISTS "external_identities" (
  "id" text not null primary key,
  "internal_user_id" text not null references "user" ("id") on delete cascade,
  "issuer" text not null,
  "subject" text not null,
  "provider_id" text,
  "created_at" text not null,
  unique ("issuer", "subject")
);

CREATE INDEX IF NOT EXISTS "external_identities_internal_user_id_idx" on "external_identities" ("internal_user_id");
