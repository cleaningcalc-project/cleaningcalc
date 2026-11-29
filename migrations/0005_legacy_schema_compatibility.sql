-- Reconcile the original 0001_initial.sql baseline with the SaaS API schema.
-- Additive only: preserves all existing rows and columns.

ALTER TABLE company_members ADD COLUMN updated_at TEXT;
UPDATE company_members SET updated_at = created_at WHERE updated_at IS NULL;

ALTER TABLE quotes ADD COLUMN cleaning_type TEXT;
UPDATE quotes SET cleaning_type = service_type WHERE cleaning_type IS NULL;

ALTER TABLE quotes ADD COLUMN area_m2 REAL;
UPDATE quotes SET area_m2 = area WHERE area_m2 IS NULL;

ALTER TABLE quotes ADD COLUMN amount_rub INTEGER;
UPDATE quotes SET amount_rub = CAST(total AS INTEGER) WHERE amount_rub IS NULL;

ALTER TABLE quotes ADD COLUMN calculation_json TEXT;
UPDATE quotes SET calculation_json = details_json WHERE calculation_json IS NULL;

ALTER TABLE auth_rate_limits ADD COLUMN rate_key TEXT;
UPDATE auth_rate_limits
SET rate_key = identifier_hash || ':' || action
WHERE rate_key IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_rate_limits_rate_key
ON auth_rate_limits(rate_key);
