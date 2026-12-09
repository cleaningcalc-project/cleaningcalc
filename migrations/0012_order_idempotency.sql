-- A client-generated key makes order creation safe to retry after ambiguous network failures.
ALTER TABLE orders ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_company_idempotency
  ON orders(company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
