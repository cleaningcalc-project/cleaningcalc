-- Rebuild the legacy rate-limit table to match the API's rate_key upsert contract.
CREATE TABLE auth_rate_limits_new (
  rate_key TEXT PRIMARY KEY,
  window_started_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO auth_rate_limits_new (rate_key,window_started_at,attempts,updated_at)
SELECT rate_key,
       CASE
         WHEN typeof(window_started_at)='integer' THEN window_started_at
         ELSE unixepoch(window_started_at)
       END,
       attempts,
       updated_at
FROM auth_rate_limits
WHERE rate_key IS NOT NULL;
DROP TABLE auth_rate_limits;
ALTER TABLE auth_rate_limits_new RENAME TO auth_rate_limits;
CREATE INDEX idx_auth_rate_limits_updated ON auth_rate_limits(updated_at);
