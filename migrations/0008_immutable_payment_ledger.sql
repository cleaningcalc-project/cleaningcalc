-- Preserve the payment ledger even if an order is removed by a future API or direct DB operation.
-- Financial corrections must be recorded as reversal rows, never by rewriting history.
CREATE TRIGGER IF NOT EXISTS prevent_order_payment_update
BEFORE UPDATE ON order_payments
BEGIN
  SELECT RAISE(ABORT, 'order_payments_are_immutable');
END;

CREATE TRIGGER IF NOT EXISTS prevent_order_payment_delete
BEFORE DELETE ON order_payments
BEGIN
  SELECT RAISE(ABORT, 'order_payments_are_immutable');
END;

CREATE TRIGGER IF NOT EXISTS prevent_order_payment_reversal_update
BEFORE UPDATE ON order_payment_reversals
BEGIN
  SELECT RAISE(ABORT, 'order_payment_reversals_are_immutable');
END;

CREATE TRIGGER IF NOT EXISTS prevent_order_payment_reversal_delete
BEFORE DELETE ON order_payment_reversals
BEGIN
  SELECT RAISE(ABORT, 'order_payment_reversals_are_immutable');
END;

CREATE TRIGGER IF NOT EXISTS prevent_order_delete_with_payments
BEFORE DELETE ON orders
WHEN EXISTS (
  SELECT 1 FROM order_payments
   WHERE company_id = OLD.company_id AND order_id = OLD.id
)
BEGIN
  SELECT RAISE(ABORT, 'orders_with_payment_history_cannot_be_deleted');
END;
