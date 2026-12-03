-- How full each usage window of an account is, as its workers last reported (PLAN 5.24).
CREATE TABLE account_usage (
  owner_id TEXT NOT NULL DEFAULT 'owner',
  account_id TEXT NOT NULL,
  window TEXT NOT NULL,
  node_id TEXT NOT NULL,
  used_percent REAL,
  reset_at INTEGER,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, window, node_id)
);
