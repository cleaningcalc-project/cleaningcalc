-- Track provider event ordering independently from local processing/update time.
-- Webhooks can arrive late or out of order; updated_at is not a provider event cursor.
ALTER TABLE company_subscriptions ADD COLUMN provider_event_at INTEGER;
