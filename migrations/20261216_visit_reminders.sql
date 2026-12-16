ALTER TABLE orders ADD COLUMN reminder_sent_at INTEGER;
ALTER TABLE orders ADD COLUMN reminder_revision INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER reset_visit_reminder
AFTER UPDATE OF scheduled_at, duration_minutes, status ON orders
WHEN OLD.scheduled_at IS NOT NEW.scheduled_at
  OR OLD.duration_minutes IS NOT NEW.duration_minutes
  OR (NEW.status NOT IN ('new','assigned') AND OLD.status IS NOT NEW.status)
BEGIN
  UPDATE orders SET reminder_sent_at = NULL, reminder_revision = reminder_revision + 1
   WHERE company_id = NEW.company_id AND id = NEW.id;
END;
