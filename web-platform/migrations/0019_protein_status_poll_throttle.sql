-- M7.13 Route B polling guard.
-- Status requests are externally billable/limited EBI dispatcher contacts.
-- Keep the provider-poll cadence and rolling cap in D1 so reloads, parallel
-- tabs and direct HTTP clients cannot bypass the browser's 5s / 24-poll UI.
ALTER TABLE protein_runs ADD COLUMN last_polled_at_ms INTEGER;
ALTER TABLE protein_runs ADD COLUMN poll_window_started_at_ms INTEGER;
ALTER TABLE protein_runs ADD COLUMN poll_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_protein_runs_poll_window
  ON protein_runs (state, poll_window_started_at_ms, last_polled_at_ms);
