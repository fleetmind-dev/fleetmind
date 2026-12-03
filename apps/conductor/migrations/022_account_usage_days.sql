-- The fullest a usage window got on each day (UTC), for the account usage page (PLAN 5.24).
CREATE TABLE account_usage_days (
  owner_id TEXT NOT NULL DEFAULT 'owner',
  account_id TEXT NOT NULL,
  window TEXT NOT NULL,
  day TEXT NOT NULL,
  peak REAL NOT NULL,
  PRIMARY KEY (account_id, window, day)
);
