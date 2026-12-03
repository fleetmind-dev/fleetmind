-- Encrypted backups of the conductor and test restores (PLAN 5.21).
CREATE TABLE backup_runs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL DEFAULT 'owner',
  kind TEXT NOT NULL,           -- backup | test
  state TEXT NOT NULL,          -- running | ok | failed
  archive TEXT,
  bytes INTEGER,
  error TEXT,
  started_by TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX backup_runs_started ON backup_runs(started_at);
