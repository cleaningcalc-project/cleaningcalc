-- Isolated sandbox receipts. Never used to grant company entitlements.
CREATE TABLE IF NOT EXISTS test_checkouts (
  id TEXT PRIMARY KEY NOT NULL,
  company_id TEXT NOT NULL REFERENCES companies(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  shop TEXT NOT NULL,
  plan_code TEXT NOT NULL,
  interval TEXT NOT NULL CHECK(interval IN ('monthly','yearly')),
  amount INTEGER NOT NULL CHECK(amount > 0),
  state TEXT NOT NULL DEFAULT 'creating' CHECK(state IN ('creating','pending','succeeded','canceled','expired')),
  payment_id TEXT UNIQUE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_test_checkout_open ON test_checkouts(company_id,shop)
  WHERE state IN ('creating','pending');
