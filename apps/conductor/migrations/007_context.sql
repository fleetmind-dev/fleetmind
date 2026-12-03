-- Shared context (PLAN 5.13): the index of the note files. The files are the truth; this is
-- rebuilt from them when it is missing or out of date.

CREATE TABLE context_notes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,            -- relative to the store directory, for example inbox/x.md
  classification TEXT,                  -- NULL: unclassified, nobody but the operator sees it
  project TEXT,
  status TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL,             -- goes up by one with every change of the file
  author TEXT NOT NULL,                 -- worker:<id>, master, conductor or an operator id
  worker_id TEXT,                       -- the job a handoff belongs to
  hash TEXT NOT NULL,                   -- sha256 of the file, to notice changes made by hand
  updated_at INTEGER NOT NULL
);
CREATE INDEX context_notes_project ON context_notes (project);

CREATE VIRTUAL TABLE context_fts USING fts5(note_id UNINDEXED, title, summary, body);

-- An edit of a canonical note that was not applied: the incoming text waits in the inbox.
CREATE TABLE context_conflicts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  note_id TEXT NOT NULL,                -- the path of the canonical note that was to change
  base_version INTEGER,                 -- the version the writer had read, when it said
  incoming_ref TEXT NOT NULL,           -- the path of the inbox entry holding the new text
  author TEXT NOT NULL,
  state TEXT NOT NULL,                  -- open | resolved
  created_at INTEGER NOT NULL
);
