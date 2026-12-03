-- D3: assign owner on request/plan rows (datasets.owner already exists).
-- ADDITIVE ONLY; not applied to any remote/production D1 in this change.
ALTER TABLE ai_requests ADD COLUMN owner TEXT;
ALTER TABLE plans ADD COLUMN owner TEXT;
