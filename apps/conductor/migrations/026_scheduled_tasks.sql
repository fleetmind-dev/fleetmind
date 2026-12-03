-- Scheduled tasks (PLAN 5.30): a request only some nodes can run, kept until one of them does it.
CREATE TABLE scheduled_tasks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL DEFAULT 'owner',
  seq INTEGER NOT NULL UNIQUE,
  title TEXT NOT NULL,
  request_json TEXT NOT NULL,
  node TEXT,
  capable_json TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  retry_minutes INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  thread_id TEXT,
  solution TEXT,
  note TEXT,
  surface TEXT,
  chat_ref TEXT,
  opened_by_message_id TEXT UNIQUE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX scheduled_tasks_state ON scheduled_tasks(state);

CREATE TABLE scheduled_task_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL DEFAULT 'owner',
  task_id TEXT NOT NULL REFERENCES scheduled_tasks(id),
  n INTEGER NOT NULL,
  at INTEGER NOT NULL,
  node TEXT,
  outcome TEXT NOT NULL,
  reason TEXT,
  thread_id TEXT,
  ended_at INTEGER
);
CREATE INDEX scheduled_task_attempts_task ON scheduled_task_attempts(task_id, n);
