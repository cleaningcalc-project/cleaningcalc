ALTER TABLE orders ADD COLUMN duration_minutes INTEGER CHECK (duration_minutes IS NULL OR (typeof(duration_minutes) = 'integer' AND duration_minutes BETWEEN 1 AND 1440));
