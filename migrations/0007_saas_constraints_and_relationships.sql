-- Align the legacy baseline's constraints and relationships with the SaaS API.
-- Preserve existing records while translating legacy executor/confirmed values.

ALTER TABLE companies ADD COLUMN phone TEXT;
ALTER TABLE companies ADD COLUMN city TEXT;
ALTER TABLE companies ADD COLUMN timezone TEXT NOT NULL DEFAULT 'Europe/Moscow';

CREATE TABLE company_members_new (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','manager','cleaner')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','invited','disabled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(company_id, user_id)
);
INSERT INTO company_members_new (id,company_id,user_id,role,status,created_at,updated_at)
SELECT id,company_id,user_id,
       CASE WHEN role='executor' THEN 'cleaner' ELSE role END,
       status,created_at,COALESCE(updated_at,created_at)
FROM company_members;
DROP TABLE company_members;
ALTER TABLE company_members_new RENAME TO company_members;
CREATE INDEX idx_members_user ON company_members(user_id);
CREATE INDEX idx_members_company_role ON company_members(company_id,role,status);

CREATE TABLE invitations_new (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  email TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('admin','manager','cleaner')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO invitations_new (id,company_id,email,role,token_hash,invited_by,expires_at,accepted_at,created_at)
SELECT id,company_id,email,
       CASE WHEN role='executor' THEN 'cleaner' ELSE role END,
       token_hash,invited_by,expires_at,accepted_at,created_at
FROM invitations;
DROP TABLE invitations;
ALTER TABLE invitations_new RENAME TO invitations;
CREATE INDEX idx_invitations_company_email ON invitations(company_id,email);

CREATE TABLE orders_new (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
  quote_id TEXT REFERENCES quotes(id) ON DELETE SET NULL,
  assigned_to TEXT REFERENCES company_members(id) ON DELETE SET NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  scheduled_at TEXT,
  address TEXT,
  service_type TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  total REAL NOT NULL DEFAULT 0 CHECK (total >= 0),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','scheduled','in_progress','completed','cancelled')),
  notes TEXT,
  amount_rub INTEGER NOT NULL DEFAULT 0 CHECK (amount_rub >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO orders_new (id,company_id,customer_id,quote_id,assigned_to,created_by,scheduled_at,address,service_type,details_json,total,status,notes,amount_rub,created_at,updated_at)
SELECT o.id,o.company_id,o.customer_id,o.quote_id,
       (SELECT cm.id FROM company_members cm WHERE cm.company_id=o.company_id AND cm.user_id=o.assigned_to LIMIT 1),
       o.created_by,o.scheduled_at,o.address,o.service_type,o.details_json,o.total,
       CASE WHEN o.status='confirmed' THEN 'scheduled' ELSE o.status END,
       o.notes,COALESCE(o.amount_rub,CAST(o.total AS INTEGER)),o.created_at,o.updated_at
FROM orders o;
DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;
CREATE INDEX idx_orders_company_status ON orders(company_id,status,scheduled_at);
CREATE INDEX idx_orders_assigned ON orders(assigned_to,status);
