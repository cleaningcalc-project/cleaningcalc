-- Preserve the customer contact details exactly as they were when each calculation was created.
-- Existing rows remain NULL and are identified as legacy snapshots by the API.
ALTER TABLE calculations ADD COLUMN client_name_snapshot TEXT;
ALTER TABLE calculations ADD COLUMN client_phone_snapshot TEXT;
ALTER TABLE calculations ADD COLUMN client_city_snapshot TEXT;
