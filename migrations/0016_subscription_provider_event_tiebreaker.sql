-- Deterministic tie-breaker for provider events sharing the same timestamp.
ALTER TABLE company_subscriptions ADD COLUMN last_provider_event_id TEXT;
