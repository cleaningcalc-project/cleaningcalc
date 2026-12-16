CREATE TABLE IF NOT EXISTS calculator_leads (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 request_id TEXT NOT NULL,
 contact_name TEXT NOT NULL,
 phone TEXT NOT NULL,
 details TEXT NOT NULL,
 amount INTEGER NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 handled_at INTEGER,
 UNIQUE(company_id,request_id)
);
CREATE INDEX IF NOT EXISTS calculator_leads_inbox ON calculator_leads(company_id,handled_at,id);