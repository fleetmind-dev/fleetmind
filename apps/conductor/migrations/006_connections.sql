-- Tools and connectors (PLAN 5.15). Credentials are vault secrets named in config_json,
-- never columns here.

CREATE TABLE connections (
  id TEXT PRIMARY KEY,                  -- the name the operator gave it
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- mcp-stdio | mcp-http | api | cli
  service TEXT NOT NULL,                -- what it reaches; several connections may lead to one
  label TEXT NOT NULL,
  classification TEXT,
  credential_mode TEXT NOT NULL DEFAULT 'vault',
  pinned INTEGER NOT NULL DEFAULT 0,
  brands_output TEXT NOT NULL DEFAULT 'unknown',  -- no | yes | unknown (PLAN 5.17)
  brand_note TEXT,
  write_route_id TEXT,                  -- the connection to write through when this one brands
  config_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL
);

CREATE TABLE connection_accounts (
  owner_id TEXT NOT NULL,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  PRIMARY KEY (connection_id, account_id)
);

CREATE TABLE connection_nodes (
  owner_id TEXT NOT NULL,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  PRIMARY KEY (connection_id, node_id)
);

-- A write a worker could not make for lack of a route that does not brand it (PLAN 5.17):
-- it waits here, with its thread, until a route exists.
CREATE TABLE pending_writes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  thread_id TEXT,
  worker_id TEXT NOT NULL,
  service TEXT NOT NULL,
  summary TEXT NOT NULL,                -- what was to be written, as the worker tried it
  state TEXT NOT NULL,                  -- waiting | retried | dropped
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX pending_writes_state ON pending_writes (state, service);
