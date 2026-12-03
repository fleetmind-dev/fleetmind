-- Where a worker's model and effort came from when the request named none (PLAN 5.18):
-- 'chat' (chosen), 'project', 'node' or 'account'. NULL: the provider's default.
ALTER TABLE workers ADD COLUMN model_from TEXT;
ALTER TABLE workers ADD COLUMN effort_from TEXT;
