-- Operators, the master, credentials, proposals and access requests, and the durable chat
-- (inbox, outbox, threads) of PLAN 5.0.

CREATE TABLE operators (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  chat_surface TEXT NOT NULL,
  chat_user_id TEXT NOT NULL,
  chat_ref TEXT NOT NULL,               -- where to write to this operator
  role TEXT NOT NULL DEFAULT 'owner',
  created_at INTEGER NOT NULL,
  UNIQUE (chat_surface, chat_user_id)
);

CREATE TABLE master (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT,
  state TEXT NOT NULL,                  -- off | starting | ready | restarting | limited
  session_ref TEXT,
  last_heartbeat_at INTEGER,
  unavailable_until INTEGER,
  restarts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- Only for vault-token and apiKey accounts, never for pinned ones. Ciphertext only.
CREATE TABLE account_credentials (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  owner_id TEXT NOT NULL,
  ciphertext BLOB NOT NULL,
  key_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rotated_at INTEGER,
  revoked_at INTEGER
);

-- Where a node-login account's credential directory is on a node, and whether it is logged in.
CREATE TABLE node_account_dirs (
  node_id TEXT NOT NULL REFERENCES nodes(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  owner_id TEXT NOT NULL,
  dir_ref TEXT NOT NULL,
  logged_in INTEGER NOT NULL DEFAULT 0,
  last_login_at INTEGER,
  PRIMARY KEY (node_id, account_id)
);

CREATE TABLE profiles (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  tier TEXT NOT NULL,
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  allowed_nodes_json TEXT NOT NULL DEFAULT '[]'
);

-- The master or a worker can propose; only the operator decides.
CREATE TABLE policy_proposals (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  target_kind TEXT NOT NULL,            -- node_policy | account
  target_id TEXT NOT NULL,
  diff_json TEXT NOT NULL,              -- { before, after, risks }
  reason TEXT NOT NULL,
  state TEXT NOT NULL,                  -- pending | approved | denied
  decided_by TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE access_requests (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,           -- master or worker:<id>
  kind TEXT NOT NULL,                   -- secret | fs_root | network | tier | account | node | connection
  name TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL,                  -- pending | granted | denied
  state_reason TEXT,
  decided_by TEXT,
  decided_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);

-- One item, one worker, an expiry. No wildcards.
CREATE TABLE grants (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  request_id TEXT,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX grants_worker ON grants (worker_id);

-- One-time ids carried by Approve and Deny buttons.
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- proposal | access | setting
  ref_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT,
  created_at INTEGER NOT NULL
);

-- Durable inbox and outbox. An incoming row is written before the surface confirms the message.
CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  surface TEXT NOT NULL,
  chat_ref TEXT NOT NULL,
  surface_msg_id TEXT,
  direction TEXT NOT NULL,              -- in | out
  operator_id TEXT,
  thread_id TEXT,
  body_ref TEXT NOT NULL REFERENCES texts(id),
  state TEXT NOT NULL,                  -- in: received | triaged | routed; out: pending_send | sending | sent | failed
  dedupe_id TEXT NOT NULL UNIQUE,       -- one row per message, however often it is delivered or produced
  meta_json TEXT NOT NULL DEFAULT '{}', -- reply target, topic, buttons
  received_at INTEGER NOT NULL,
  acked_at INTEGER,
  sent_at INTEGER
);
CREATE INDEX chat_queue ON chat_messages (direction, state, received_at);

CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  seq INTEGER NOT NULL UNIQUE,          -- the short tag the operator types: t7
  title TEXT NOT NULL,
  surface TEXT,
  chat_ref TEXT,
  chat_topic_ref TEXT,
  state TEXT NOT NULL,                  -- open | running | waiting_owner | done | failed | stopped
  opened_by_message_id TEXT UNIQUE,     -- one thread per triaged message, even if triage runs twice
  project TEXT,
  request_json TEXT NOT NULL,           -- what to run, kept so a waiting thread can be retried
  note TEXT,                            -- why it waits, or why it failed
  last_activity_at INTEGER NOT NULL,
  last_report_at INTEGER,
  result_summary TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX threads_state ON threads (state);

CREATE TABLE thread_workers (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  worker_id TEXT NOT NULL REFERENCES workers(id),
  owner_id TEXT NOT NULL,
  PRIMARY KEY (thread_id, worker_id)
);

-- Hash of the per-worker token the node presents for MCP calls.
ALTER TABLE workers ADD COLUMN mcp_token_hash TEXT;
