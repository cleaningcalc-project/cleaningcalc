-- Immutable tenant-scoped payment ledger for completed service orders.
CREATE TABLE IF NOT EXISTS order_payments (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  received_by TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'card', 'transfer', 'other')),
  note TEXT,
  paid_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (company_id, order_id)
    REFERENCES orders(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, received_by)
    REFERENCES company_memberships(company_id, user_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_order_payments_company_paid
  ON order_payments(company_id, paid_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_payments_order
  ON order_payments(company_id, order_id, paid_at DESC);
