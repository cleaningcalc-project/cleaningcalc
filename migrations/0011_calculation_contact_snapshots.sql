-- Preserve the customer contact details exactly as they were when each calculation was created.
-- Existing rows remain NULL and are identified as legacy snapshots by the API.
ALTER TABLE calculations ADD COLUMN client_name_snapshot TEXT;
ALTER TABLE calculations ADD COLUMN client_phone_snapshot TEXT;
ALTER TABLE calculations ADD COLUMN client_city_snapshot TEXT;

-- Once a calculation is created, its contact snapshot is historical evidence and cannot be edited.
CREATE TRIGGER IF NOT EXISTS prevent_calculation_contact_snapshot_update
BEFORE UPDATE OF client_name_snapshot, client_phone_snapshot, client_city_snapshot ON calculations
WHEN OLD.client_name_snapshot IS NOT NEW.client_name_snapshot
  OR OLD.client_phone_snapshot IS NOT NEW.client_phone_snapshot
  OR OLD.client_city_snapshot IS NOT NEW.client_city_snapshot
BEGIN
  SELECT RAISE(ABORT, 'calculation_contact_snapshot_is_immutable');
END;
