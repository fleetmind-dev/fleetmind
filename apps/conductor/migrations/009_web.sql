-- The web UI's sign-in (PLAN 5.9): a one-time link sent to the operator's chat, then a session.
-- Only hashes are stored: a copy of this database opens no session.

CREATE TABLE web_logins (
  token_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE web_sessions (
  id_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  csrf TEXT NOT NULL,                   -- anti-forgery token of the session's forms
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
