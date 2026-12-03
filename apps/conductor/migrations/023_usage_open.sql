-- Whether the operator keeps the sidebar usage meter open (PLAN 5.24); closed by default.
ALTER TABLE operator_prefs ADD COLUMN usage_open INTEGER NOT NULL DEFAULT 0;
