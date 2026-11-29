-- Pin each authenticated session to one active company membership.
-- The current baseline migration (migrations/0001_initial.sql) already creates
-- sessions.active_company_id. Do not ALTER TABLE here: older setup paths may
-- have already created the column, and SQLite has no portable
-- ADD COLUMN IF NOT EXISTS syntax.

UPDATE sessions
SET active_company_id = (
  SELECT cm.company_id
  FROM company_members cm
  JOIN companies c ON c.id=cm.company_id
  WHERE cm.user_id=sessions.user_id AND cm.status='active' AND c.status='active'
  ORDER BY cm.created_at ASC
  LIMIT 1
)
WHERE active_company_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_active_company ON sessions(active_company_id);
