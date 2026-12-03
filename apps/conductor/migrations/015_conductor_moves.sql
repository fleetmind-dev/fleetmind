-- Moving the conductor and master to another enrolled machine (PLAN 5.19).
CREATE TABLE conductor_transfers (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL DEFAULT 'owner',
  target_node_id TEXT NOT NULL REFERENCES nodes(id),
  new_url TEXT NOT NULL,
  new_pubkey TEXT,
  state TEXT NOT NULL,          -- checking | frozen | copying | verifying | switching | redirecting | done | rolled_back
  snapshot_sha256 TEXT,
  digest_json TEXT,
  moved_json TEXT NOT NULL DEFAULT '[]',   -- node ids that took the handover
  note TEXT,
  started_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  switched_at INTEGER,
  finished_at INTEGER
);
