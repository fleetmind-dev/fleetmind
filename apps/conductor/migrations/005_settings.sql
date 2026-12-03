-- Settings (PLAN 5.16): the operator's preferences, global and overridable per node and project.

CREATE TABLE settings (
  owner_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,             -- global | node | project
  scope_id TEXT NOT NULL,               -- node id or project name; empty for global
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_kind, scope_id, key)
);

-- Quiet hours: a message that is not a blocker waits in the outbox until this time.
ALTER TABLE chat_messages ADD COLUMN hold_until INTEGER;
