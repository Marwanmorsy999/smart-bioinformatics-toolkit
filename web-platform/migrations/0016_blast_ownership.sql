-- M7.21.3 BLAST ownership. FORWARD-ONLY ADDITIVE: no DROP, no column
-- redefinition, no REPLACE, no DELETE, no rewrite of existing rows. SQLite
-- ALTER TABLE ADD COLUMN leaves existing rows NULL, so legacy BLAST jobs and
-- consents have no owner and fail closed at the authorization gate. No secrets.
ALTER TABLE blast_consents ADD COLUMN owner TEXT;
ALTER TABLE blast_requests ADD COLUMN owner TEXT;

CREATE INDEX IF NOT EXISTS idx_blast_requests_owner_created
  ON blast_requests (owner, created_at DESC);
