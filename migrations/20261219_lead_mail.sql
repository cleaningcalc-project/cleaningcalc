CREATE TABLE IF NOT EXISTS lead_mail_preferences (
 company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
 PRIMARY KEY(company_id,user_id)
);