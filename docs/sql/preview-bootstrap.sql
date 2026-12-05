-- CleaningCalc 2.0 — Preview D1 bootstrap
-- Target: cleaningcalc-v2-preview only.
-- Apply this complete file once in the Cloudflare D1 Console.
-- Do not apply to production or to cleaningcalc-saas-test.

CREATE TABLE IF NOT EXISTS companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT,
  phone TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  full_name TEXT,
  email_verified_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS company_memberships (
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'administrator', 'manager', 'executor')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (company_id, user_id),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memberships_user ON company_memberships(user_id, is_active);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  revoked_at INTEGER,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('administrator', 'manager', 'executor')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (company_id, invited_by)
    REFERENCES company_memberships(company_id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_invitations_company_email ON invitations(company_id, email);

CREATE TABLE IF NOT EXISTS company_settings (
  company_id TEXT PRIMARY KEY,
  rates_json TEXT NOT NULL DEFAULT '{"regular":90,"general":160,"after":220}',
  extras_json TEXT NOT NULL DEFAULT '{"windows":350,"fridge":700,"oven":800,"balcony":900,"ironing":600,"supplies":400}',
  valid_days INTEGER NOT NULL DEFAULT 7 CHECK (valid_days BETWEEN 1 AND 90),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  name TEXT,
  phone TEXT,
  city TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, created_by)
    REFERENCES company_memberships(company_id, user_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_customers_company_created ON customers(company_id, created_at DESC);

CREATE TABLE IF NOT EXISTS calculations (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  customer_id TEXT,
  cleaning_type TEXT NOT NULL CHECK (cleaning_type IN ('regular', 'general', 'after')),
  area REAL NOT NULL CHECK (area >= 0),
  rooms INTEGER NOT NULL DEFAULT 0,
  bathrooms INTEGER NOT NULL DEFAULT 0,
  windows_count INTEGER NOT NULL DEFAULT 0,
  base_amount INTEGER NOT NULL,
  extras_amount INTEGER NOT NULL DEFAULT 0,
  adjustment_amount INTEGER NOT NULL DEFAULT 0,
  total_amount INTEGER NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (company_id, created_by)
    REFERENCES company_memberships(company_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (company_id, customer_id)
    REFERENCES customers(company_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_calculations_company_created ON calculations(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_calculations_company_creator ON calculations(company_id, created_by, created_at DESC);

CREATE TABLE IF NOT EXISTS email_verification_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_email_verification_user ON email_verification_tokens(user_id, expires_at);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL
);

-- Migration 0003: attach email verification to the exact invitation.
ALTER TABLE email_verification_tokens
  ADD COLUMN invitation_id TEXT REFERENCES invitations(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_email_verification_invitation
  ON email_verification_tokens(invitation_id);
