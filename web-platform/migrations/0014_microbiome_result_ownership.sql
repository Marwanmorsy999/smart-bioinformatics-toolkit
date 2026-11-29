-- M7.16B microbiome result ownership. ADDITIVE ONLY, LOCAL ONLY: one new table
-- keyed by the exact microbiome run public id. No existing table, INSERT
-- signature or row is altered, and no scientific result is invented here.
-- Do NOT apply to any remote/staging D1 as part of this task.
--
-- The single seeded row explicitly approves the one deliberate public demo run
-- (the genuine M7.14.3 run used by the public preview snapshots). It permits
-- PUBLIC READ ACCESS ONLY to that stored run's result; it contains no result
-- data. Every other run is private until a verified human session is recorded
-- as its owner by the /run handler.

CREATE TABLE IF NOT EXISTS microbiome_run_ownership (
  run_id TEXT PRIMARY KEY,
  owner TEXT,
  project_id TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_microbiome_run_ownership_owner ON microbiome_run_ownership (owner);

INSERT OR IGNORE INTO microbiome_run_ownership (run_id, owner, project_id, is_demo)
  VALUES ('job_a8817e35d7534d98', NULL, NULL, 1);
