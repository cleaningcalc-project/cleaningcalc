-- DRAFT ONLY — CleaningCalc PostgreSQL baseline
-- Derived from the 2026-12-01 visual Preview D1 schema audit.
-- NOT approved for production or data import. Review docs/POSTGRES_SCHEMA_DRAFT_NOTES.md.
-- Apply only to a disposable local/test PostgreSQL database after review.

BEGIN;
CREATE TABLE companies (
 id text PRIMARY KEY, name text NOT NULL, slug text NOT NULL UNIQUE,
 status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleted')),
 plan text NOT NULL DEFAULT 'trial',
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 phone text, city text, timezone text NOT NULL DEFAULT 'Europe/Moscow'
);
CREATE TABLE users (
 id text PRIMARY KEY, email text NOT NULL, password_hash text NOT NULL,
 full_name text NOT NULL, phone text,
 status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
 email_verified_at timestamptz, last_login_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX users_email_lower_unique ON users (lower(email));
CREATE TABLE company_members (
 id text PRIMARY KEY,
 company_id text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 role text NOT NULL CHECK (role IN ('owner','admin','manager','cleaner')),
 status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','invited','disabled')),
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE (company_id,user_id)
);
CREATE TABLE invitations (
 id text PRIMARY KEY,
 company_id text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 email text NOT NULL, role text NOT NULL CHECK (role IN ('admin','manager','cleaner')),
 token_hash text NOT NULL UNIQUE,
 invited_by text REFERENCES users(id) ON DELETE SET NULL,
 expires_at timestamptz NOT NULL, accepted_at timestamptz, claim_nonce text,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE customers (
 id text PRIMARY KEY,
 company_id text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 name text NOT NULL, phone text, email text, address text, notes text,
 created_by text REFERENCES users(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE quotes (
 id text PRIMARY KEY,
 company_id text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 customer_id text REFERENCES customers(id) ON DELETE SET NULL,
 created_by text REFERENCES users(id) ON DELETE SET NULL,
 service_type text NOT NULL DEFAULT 'regular',
 area double precision NOT NULL DEFAULT 0 CHECK (area >= 0),
 rooms integer NOT NULL DEFAULT 0 CHECK (rooms >= 0),
 bathrooms integer NOT NULL DEFAULT 0 CHECK (bathrooms >= 0),
 details_json text NOT NULL DEFAULT '{}',
 subtotal double precision NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
 total double precision NOT NULL DEFAULT 0 CHECK (total >= 0),
 currency text NOT NULL DEFAULT 'RUB',
 status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','accepted','rejected','expired')),
 valid_until timestamptz,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 cleaning_type text, area_m2 double precision, amount_rub bigint, calculation_json text
);
CREATE TABLE orders (
 id text PRIMARY KEY,
 company_id text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 customer_id text REFERENCES customers(id) ON DELETE SET NULL,
 quote_id text REFERENCES quotes(id) ON DELETE SET NULL,
 assigned_to text REFERENCES company_members(id) ON DELETE SET NULL,
 created_by text REFERENCES users(id) ON DELETE SET NULL,
 scheduled_at text, address text, service_type text,
 details_json text NOT NULL DEFAULT '{}',
 total double precision NOT NULL DEFAULT 0 CHECK (total >= 0),
 status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','scheduled','in_progress','completed','cancelled')),
 notes text, amount_rub bigint NOT NULL DEFAULT 0 CHECK (amount_rub >= 0),
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE sessions (
 id text PRIMARY KEY,
 user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 active_company_id text REFERENCES companies(id) ON DELETE SET NULL,
 token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
 last_seen_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE audit_logs (
 id text PRIMARY KEY,
 company_id text REFERENCES companies(id) ON DELETE CASCADE,
 actor_user_id text REFERENCES users(id) ON DELETE SET NULL,
 action text NOT NULL, entity_type text, entity_id text,
 metadata_json text NOT NULL DEFAULT '{}', ip_address text,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE auth_rate_limits (
 rate_key text PRIMARY KEY, window_started_at bigint NOT NULL,
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE company_settings (
 company_id text PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
 settings_json text NOT NULL DEFAULT '{}',
 updated_by text REFERENCES users(id) ON DELETE SET NULL,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE password_reset_tokens (
 id text PRIMARY KEY,
 user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
 used_at timestamptz, claim_nonce text, created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_members_user ON company_members(user_id);
CREATE INDEX idx_members_company_role ON company_members(company_id,role,status);
CREATE INDEX idx_invitations_company_email ON invitations(company_id,email);
CREATE INDEX idx_customers_company_created ON customers(company_id,created_at DESC);
CREATE INDEX idx_quotes_company_created ON quotes(company_id,created_at DESC);
CREATE INDEX idx_orders_company_status ON orders(company_id,status,scheduled_at);
CREATE INDEX idx_orders_assigned ON orders(assigned_to,status);
CREATE INDEX idx_sessions_user_expiry ON sessions(user_id,expires_at);
CREATE INDEX idx_sessions_active_company ON sessions(active_company_id);
CREATE INDEX idx_audit_company_created ON audit_logs(company_id,created_at DESC);
CREATE INDEX idx_auth_rate_limits_updated ON auth_rate_limits(updated_at);
CREATE INDEX idx_password_reset_user_created ON password_reset_tokens(user_id,created_at DESC);
CREATE INDEX idx_password_reset_expiry ON password_reset_tokens(expires_at,used_at);
COMMIT;
