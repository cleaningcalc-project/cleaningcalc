-- Support bounded cleanup of expired rate-limit buckets without scanning the full table.
CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_window_started
  ON auth_rate_limits(window_started_at);
