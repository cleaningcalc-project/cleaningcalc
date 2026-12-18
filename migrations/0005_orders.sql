-- Composite parent key required for tenant-safe calculation references.
CREATE UNIQUE INDEX IF NOT EXISTS idx_calculations_company_id
  ON calculations(company_id, id);

-- Orders and immutable activity history, isolated by company.
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  customer_id TEXT,
  calculation_id TEXT,
  created_by TEXT NOT NULL,
  assigned_to TEXT,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'assigned', 'in_progress', 'completed', 'cancelled')),
  scheduled_at INTEGER,
  address TEXT,
  notes TEXT,
  price_amount INTEGER NOT NULL DEFAULT 0 CHECK (price_amount >= 0),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, created_by)
    REFERENCES company_memberships(company_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (company_id, assigned_to)
    REFERENCES company_memberships(company_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (company_id, customer_id)
    REFERENCES customers(company_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (company_id, calculation_id)
    REFERENCES calculations(company_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_orders_company_status_created
  ON orders(company_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_assignee_status
  ON orders(company_id, assigned_to, status, scheduled_at);
CREATE TABLE IF NOT EXISTS order_events (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('created', 'assigned', 'status_changed', 'updated')),
  old_value TEXT,
  new_value TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (company_id, order_id)
    REFERENCES orders(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, actor_id)
    REFERENCES company_memberships(company_id, user_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_order_events_company_order
  ON order_events(company_id, order_id, created_at DESC);
