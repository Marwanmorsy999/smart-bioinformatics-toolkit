-- One caller at a time moves a microbiome run forward: an open page or the
-- scheduled follower. Two callers together could submit the same Galaxy job
-- twice. The value is the time (ms) until which the current caller holds it.
ALTER TABLE microbiome_runs ADD COLUMN advance_lease_ms INTEGER;
