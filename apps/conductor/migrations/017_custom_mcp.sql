-- Custom MCP servers (PLAN 5.22): which projects may use a connection, and OAuth sign-ins the
-- conductor runs for a remote server. Tokens are vault entries, never columns here.

ALTER TABLE connections ADD COLUMN projects_json TEXT NOT NULL DEFAULT '[]';  -- empty: every project

CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,          -- sha256 of the state sent to the authorization server
  owner_id TEXT NOT NULL,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  operator_id TEXT NOT NULL,            -- who started it
  verifier TEXT NOT NULL,               -- PKCE code verifier, useless without the code
  redirect_uri TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
