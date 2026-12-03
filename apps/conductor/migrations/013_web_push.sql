-- Web push subscriptions of the installed web app (PLAN 5.18): where to send, and the keys the
-- browser gave to encrypt for it. A notification carries no task text.

CREATE TABLE web_push (
  endpoint TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
