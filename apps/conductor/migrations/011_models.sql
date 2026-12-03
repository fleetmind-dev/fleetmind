-- Model and effort per worker and task (PLAN 5.18). NULL: the provider's default.
-- A worker's pair is what its next turn runs with; a task keeps the pair it started with, so
-- the project task history still shows it after the worker is gone.
ALTER TABLE workers ADD COLUMN model TEXT;
ALTER TABLE workers ADD COLUMN effort TEXT;
ALTER TABLE tasks ADD COLUMN model TEXT;
ALTER TABLE tasks ADD COLUMN effort TEXT;
-- A node chat starts a new agent for a turn after the last one ended: the chat keeps the pair.
ALTER TABLE chats ADD COLUMN model TEXT;
ALTER TABLE chats ADD COLUMN effort TEXT;
