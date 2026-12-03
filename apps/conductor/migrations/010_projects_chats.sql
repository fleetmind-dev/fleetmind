-- Projects, chat targets and per-node sign-in state (PLAN 5.16, 5.18).
-- A project's id is its name: the `project` text columns of threads, loops, workers, settings,
-- context notes and artifacts already hold it, so they reference this table by value.

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  repo_url TEXT,
  classification TEXT,
  created_at INTEGER NOT NULL,
  archived_at INTEGER
);

-- Pins only narrow: an empty list means any node or account the policy allows.
CREATE TABLE project_nodes (
  project_id TEXT NOT NULL REFERENCES projects(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  PRIMARY KEY (project_id, node_id)
);

CREATE TABLE project_accounts (
  project_id TEXT NOT NULL REFERENCES projects(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  PRIMARY KEY (project_id, account_id)
);

-- One conversation in the web UI. Its messages are chat_messages with surface 'web' and
-- chat_ref = chats.id, so they go through the same durable inbox and outbox as any chat.
CREATE TABLE chats (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,            -- master | thread | node
  target_id TEXT,                       -- thread id or node id; NULL for the master
  project_id TEXT,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL
);
CREATE INDEX chats_target ON chats (target_kind, target_id);

-- What the Accounts screen shows per node. A pending sign-in keeps only the link and code the
-- provider printed for the operator; they expire with the flow. No credential is stored.
ALTER TABLE node_account_dirs ADD COLUMN sign_in_state TEXT NOT NULL DEFAULT 'not_signed_in';
ALTER TABLE node_account_dirs ADD COLUMN sign_in_checked_at INTEGER;
ALTER TABLE node_account_dirs ADD COLUMN expires_at INTEGER;
ALTER TABLE node_account_dirs ADD COLUMN sign_in_link TEXT;
ALTER TABLE node_account_dirs ADD COLUMN sign_in_code TEXT;
ALTER TABLE node_account_dirs ADD COLUMN sign_in_until INTEGER;
UPDATE node_account_dirs SET sign_in_state = 'signed_in' WHERE logged_in = 1;
