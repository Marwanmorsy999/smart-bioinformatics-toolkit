-- M7.15 provider ownership + consent binding + artifact upload ledger.
-- ADDITIVE ONLY: no DROP, no column redefinition, no REPLACE, no DELETE, no
-- rewrite of existing rows. SQLite ALTER TABLE ADD COLUMN is additive; existing
-- rows keep NULL and simply match nothing. No secrets. NOT run against any
-- remote/staging D1 in this task; operator applies it separately.

-- ------------------------------------------------------- provider_consents
-- M7.15 owner-scoped, dataset-hash + operation + transfer-scope-bound consent.
ALTER TABLE provider_consents ADD COLUMN owner TEXT;
ALTER TABLE provider_consents ADD COLUMN dataset_sha256 TEXT;
ALTER TABLE provider_consents ADD COLUMN operation TEXT;
ALTER TABLE provider_consents ADD COLUMN transfer_scope TEXT;

-- ------------------------------------------------------------ provider_jobs
ALTER TABLE provider_jobs ADD COLUMN owner TEXT;

-- -------------------------------------------------------- provider_transfers
ALTER TABLE provider_transfers ADD COLUMN owner TEXT;

-- -------------------------------------------------------- provider_artifacts
ALTER TABLE provider_artifacts ADD COLUMN owner TEXT;

-- ------------------------------------------------------- artifact upload ledger
-- Per-owner bounded upload accounting. Counts toward MAX_OWNER_UPLOADS /
-- MAX_OWNER_ARTIFACT_BYTES while status='pending'; stored artifacts are counted
-- from provider_artifacts(owner, status='stored').
CREATE TABLE IF NOT EXISTS artifact_upload_ledger (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_artifact_upload_ledger_owner_created
  ON artifact_upload_ledger (owner, created_at);
