-- Pin each authenticated session to one active company membership.
-- This supports users who work for more than one cleaning company.
ALTER TABLE sessions ADD COLUMN active_company_id TEXT REFERENCES companies(id) ON DELETE SET NULL;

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
