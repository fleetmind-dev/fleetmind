-- Accounts, the nodes they may run on, and the ephemeral workers with their tasks and events.

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,                  -- the slug the operator types, for example work-account
  owner_id TEXT NOT NULL,
  provider TEXT NOT NULL,               -- adapter id
  kind TEXT NOT NULL,                   -- subscription | apiKey
  label TEXT NOT NULL,
  credential_mode TEXT NOT NULL,        -- node-login | vault-token | apiKey
  pinned INTEGER NOT NULL DEFAULT 0,
  max_concurrent INTEGER NOT NULL DEFAULT 1,
  caps_json TEXT NOT NULL DEFAULT '{}', -- classification, artifact rule, context lists, usage caps
  health TEXT NOT NULL DEFAULT 'ok',    -- ok | limited | revoked
  health_at INTEGER,
  health_until INTEGER,                 -- when a limited account may be used again
  expires_at INTEGER,                   -- expiry of a vault token
  created_at INTEGER NOT NULL
);

-- The account's allowedNodes. A worker runs only when this row exists AND the node policy
-- lists the account.
CREATE TABLE account_nodes (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  owner_id TEXT NOT NULL,
  PRIMARY KEY (account_id, node_id)
);

-- Prompts and other long text, kept out of the rows that reference it.
CREATE TABLE texts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Rows are history; the processes behind them are gone when the job ends.
CREATE TABLE workers (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  profile_id TEXT,
  adapter TEXT NOT NULL,
  purpose TEXT NOT NULL,
  effective_scope_json TEXT NOT NULL,
  effective_settings_json TEXT NOT NULL DEFAULT '{}',
  workdir TEXT,
  ttl_seconds INTEGER NOT NULL,
  state TEXT NOT NULL,                  -- starting | running | stopped | failed | expired | lost
  session_ref TEXT,
  spawned_by TEXT NOT NULL,             -- master, a loop or an operator command
  project TEXT,
  keep INTEGER NOT NULL DEFAULT 0,      -- 1: stays for follow-up tasks until stopped or expired
  loop_id TEXT,
  end_reason TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX workers_state ON workers (state, node_id);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  worker_id TEXT NOT NULL REFERENCES workers(id),
  prompt_ref TEXT NOT NULL REFERENCES texts(id),
  state TEXT NOT NULL,                  -- queued | running | done | failed
  started_at INTEGER,
  ended_at INTEGER,
  result_summary TEXT,
  usage_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX tasks_worker ON tasks (worker_id, created_at);

-- Worker output as the node reported it, already redacted. Bounded by age.
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL,                 -- per worker, assigned by the node; resends are ignored
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  UNIQUE (worker_id, seq)
);
