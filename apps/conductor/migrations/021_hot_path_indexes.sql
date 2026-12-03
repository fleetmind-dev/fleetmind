-- Queries that run on every message or every sweep, so they never scan a whole table.
-- The event retention sweep (every 10 s).
CREATE INDEX events_ts ON events (ts);
-- A chat's recent messages, its log, and a reply's lookup by the chat service's message id.
CREATE INDEX chat_messages_chat ON chat_messages (chat_ref, received_at);
-- An account's tasks today (the soft cap the scheduler checks).
CREATE INDEX workers_account ON workers (account_id);
