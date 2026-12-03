-- What each operator chose for themselves in the web UI: the theme (PLAN 5.27).
CREATE TABLE operator_prefs (
  operator_id TEXT PRIMARY KEY,
  theme TEXT NOT NULL DEFAULT 'system',
  updated_at INTEGER NOT NULL
);
