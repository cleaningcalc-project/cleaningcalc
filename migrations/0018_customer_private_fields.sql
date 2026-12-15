-- Optional internal profile fields. Never include these in public quote snapshots.
ALTER TABLE customers ADD COLUMN address TEXT;
ALTER TABLE customers ADD COLUMN notes TEXT;
