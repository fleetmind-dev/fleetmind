-- Nodes, their signed policies, enrolment codes and the audit log.
-- Every table carries owner_id (one value today) so tenancy can be added later.

CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  label TEXT NOT NULL UNIQUE,
  pubkey TEXT,                          -- Ed25519 identity key; NULL once the node is removed
  box_pubkey TEXT,                      -- X25519 key for sealed boxes
  status TEXT NOT NULL,                 -- active | removed
  tags TEXT NOT NULL DEFAULT '[]',
  preference REAL NOT NULL DEFAULT 0.5,
  last_seen INTEGER,
  last_metrics_json TEXT,
  policy_id TEXT,
  instr_counter INTEGER NOT NULL DEFAULT 0,   -- last signed instruction sent to this node
  instr_hash TEXT,
  agent_version TEXT,
  platform TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE node_policies (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  version INTEGER NOT NULL,
  body_json TEXT NOT NULL,
  signature TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  UNIQUE (node_id, version)
);

CREATE TABLE enrolments (
  code_hash TEXT PRIMARY KEY,           -- hash of the proof key derived from the one-time secret
  owner_id TEXT NOT NULL,
  node_label TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX audit_action ON audit (action, id);

CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  value TEXT NOT NULL
);
