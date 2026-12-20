-- Revocable, expiring customer-facing quote links. Only token hashes are stored.
CREATE TABLE IF NOT EXISTS public_quote_links (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  calculation_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (calculation_id) REFERENCES calculations(id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, created_by)
    REFERENCES company_memberships(company_id, user_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_public_quote_links_company
  ON public_quote_links(company_id, calculation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_public_quote_links_expiry
  ON public_quote_links(expires_at);
