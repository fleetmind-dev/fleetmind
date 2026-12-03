-- Passkeys for the web UI's sign-in (PLAN 5.18): the public key of each, never a secret.

CREATE TABLE web_passkeys (
  id TEXT PRIMARY KEY,                  -- the credential id, base64url
  owner_id TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  public_key TEXT NOT NULL,             -- SPKI DER, base64url
  algorithm INTEGER NOT NULL,           -- COSE algorithm: -7 (ES256) or -257 (RS256)
  sign_count INTEGER NOT NULL DEFAULT 0,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
