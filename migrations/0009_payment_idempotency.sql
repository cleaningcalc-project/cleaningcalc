-- A client-generated key makes payment writes safe to retry after ambiguous network failures.
ALTER TABLE order_payments ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_payments_company_idempotency
  ON order_payments(company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
