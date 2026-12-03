-- Action cards in chat (PLAN 5.25): a form the master proposes, which only its operator
-- submits, once, before it expires. The operator's answers are never stored here.
CREATE TABLE action_cards (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  params_json TEXT NOT NULL,            -- what the master set in advance
  surface TEXT NOT NULL,
  chat_ref TEXT NOT NULL,
  operator_id TEXT NOT NULL,            -- the only one who may submit it
  created_by TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',   -- open | used | done | failed
  result TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
