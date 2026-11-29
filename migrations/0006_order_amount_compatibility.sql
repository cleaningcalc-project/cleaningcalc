-- Add the SaaS API amount field to orders created under the original baseline.
ALTER TABLE orders ADD COLUMN amount_rub INTEGER;
UPDATE orders SET amount_rub = CAST(total AS INTEGER) WHERE amount_rub IS NULL;
