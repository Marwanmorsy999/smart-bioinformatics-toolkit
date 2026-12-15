-- Global, atomic rate slot for remote NCBI BLAST CMD=Put requests.
-- One row is enough because the NCBI policy is global to this service:
-- no more than one server contact every ten seconds.
-- No FASTA, hash, owner, provider response, or credential is stored here.
CREATE TABLE IF NOT EXISTS blast_submit_throttle (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  next_allowed_at INTEGER NOT NULL DEFAULT 0,
  reservation_id TEXT
);

INSERT OR IGNORE INTO blast_submit_throttle (singleton_id, next_allowed_at, reservation_id)
VALUES (1, 0, NULL);
