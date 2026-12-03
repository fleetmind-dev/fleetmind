-- A paused node takes no new work until the operator resumes it.
ALTER TABLE nodes ADD COLUMN paused_at INTEGER;
ALTER TABLE nodes ADD COLUMN paused_by TEXT;
