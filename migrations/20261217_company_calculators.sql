CREATE TABLE IF NOT EXISTS company_calculators (
  company_id TEXT PRIMARY KEY NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL UNIQUE,
  published_at INTEGER NOT NULL DEFAULT (unixepoch())
);