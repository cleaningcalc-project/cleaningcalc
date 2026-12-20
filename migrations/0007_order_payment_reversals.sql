-- Immutable audit trail for reversing erroneous payments. Original payment rows are never edited.
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_payments_company_id
  ON order_payments(company_id, id);
CREATE TABLE IF NOT EXISTS order_payment_reversals (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  reversed_by TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  reversed_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(company_id, payment_id),
  FOREIGN KEY (company_id, payment_id)
    REFERENCES order_payments(company_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (company_id, reversed_by)
    REFERENCES company_memberships(company_id, user_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_payment_reversals_payment
  ON order_payment_reversals(company_id, payment_id);
CREATE INDEX IF NOT EXISTS idx_order_payment_reversals_company_date
  ON order_payment_reversals(company_id, reversed_at DESC);
