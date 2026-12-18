-- Make reversal retries safe after ambiguous network failures.
-- Existing rows remain valid with NULL keys; new requests provide a client-generated key.
ALTER TABLE order_payment_reversals ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_payment_reversals_company_idempotency
  ON order_payment_reversals(company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
