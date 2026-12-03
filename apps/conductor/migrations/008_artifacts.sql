-- Artifacts (PLAN 5.12): what workers produced, where copies live, and the transfers between
-- nodes. Metadata only; the content stays on the nodes.

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,                  -- chosen by the origin node: one per worker and file
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- file | directory | repo | log | report
  name TEXT NOT NULL,                   -- path inside the worker's output directory
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  worker_id TEXT NOT NULL REFERENCES workers(id),
  task_id TEXT,
  account_id TEXT NOT NULL,
  origin_node_id TEXT NOT NULL REFERENCES nodes(id),
  home_node_id TEXT REFERENCES nodes(id), -- where its effective rule wants it; NULL: stays
  classification TEXT NOT NULL,
  rule_json TEXT NOT NULL DEFAULT '{}', -- per-artifact rule set by the operator
  retention_json TEXT NOT NULL,         -- the effective retention when it was registered
  restricted INTEGER NOT NULL DEFAULT 0, -- holds a released secret value: stays until the operator decides
  final INTEGER NOT NULL DEFAULT 0,     -- 0 while the job still runs and the file may change
  state TEXT NOT NULL,                  -- local | moving | homed | expired | deleted
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  deleted_at INTEGER                    -- set when the last copy is gone: the row is a tombstone
);
CREATE INDEX artifacts_worker ON artifacts (worker_id);
CREATE INDEX artifacts_expiry ON artifacts (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE artifact_copies (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  owner_id TEXT NOT NULL,
  path_ref TEXT NOT NULL,               -- where the node keeps it, relative to its artifact store
  verified_at INTEGER NOT NULL,         -- when the node last proved the hash
  PRIMARY KEY (artifact_id, node_id)
);

CREATE TABLE transfers (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  src_node_id TEXT NOT NULL REFERENCES nodes(id),
  dst_node_id TEXT NOT NULL REFERENCES nodes(id),
  mode TEXT NOT NULL,                   -- move | copy
  state TEXT NOT NULL,                  -- queued | running | committed | done | failed | refused | cancelled | expired
  chunk_size INTEGER NOT NULL,
  chunks_total INTEGER NOT NULL,
  chunks_done_bitmap TEXT NOT NULL DEFAULT '', -- chunks the destination acknowledged (base64url)
  attempts INTEGER NOT NULL DEFAULT 0,
  reason TEXT,                          -- why it failed, was refused or cancelled
  requested_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX transfers_state ON transfers (state);
