-- Continuous mode (PLAN 5.14): a loop is a standing order that starts one worker after another.

CREATE TABLE loops (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,            -- the slug the operator types: /pause nightly
  project TEXT NOT NULL,
  queue_json TEXT NOT NULL,             -- { kind: list | checklist | issues, ... }
  node_id TEXT REFERENCES nodes(id),    -- NULL: any node its policy allows
  account_id TEXT REFERENCES accounts(id),
  scope_json TEXT NOT NULL,
  max_parallel INTEGER NOT NULL DEFAULT 1,
  budget_json TEXT NOT NULL DEFAULT '{}',
  report_at TEXT NOT NULL,              -- HH:MM, the hour of the daily report
  state TEXT NOT NULL,                  -- running | paused | backoff | idle | stopped | done
  note TEXT,                            -- why it is paused or backing off
  approved_by TEXT,                     -- NULL while it waits for the operator's approval
  backoff_until INTEGER,
  backoff_since INTEGER,                -- start of the backoff it is in now
  backoff_step INTEGER NOT NULL DEFAULT 0, -- limit hits in a row with no reset time reported
  backoff_ms INTEGER NOT NULL DEFAULT 0,   -- time spent backing off since the last report
  failures INTEGER NOT NULL DEFAULT 0,     -- failed or empty iterations in a row
  reported_at INTEGER,                  -- when the last daily report was made
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- One row per attempt at a task. Rows of the master's own task list have no source_ref and
-- start as pending. A task is claimed before its worker starts, so no two loops take the same
-- one; an attempt that did not complete is failed or released and the task can be taken again.
CREATE TABLE loop_tasks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  loop_id TEXT NOT NULL REFERENCES loops(id),
  queue_key TEXT NOT NULL,              -- identifies the queue across loops
  source_ref TEXT,                      -- issue number, checklist item; NULL for the task list
  title TEXT NOT NULL,
  state TEXT NOT NULL,                  -- pending | claimed | done | failed | released
  worker_id TEXT,
  result_summary TEXT,
  claimed_at INTEGER,
  ended_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX loop_tasks_loop ON loop_tasks (loop_id, state);
-- At most one live claim per item of a queue, whichever loop holds it.
CREATE UNIQUE INDEX loop_tasks_claim ON loop_tasks (queue_key, source_ref) WHERE state = 'claimed';
