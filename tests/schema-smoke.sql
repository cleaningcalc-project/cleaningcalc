-- D1 schema smoke test: tenant isolation, roles, company-scoped sessions and one-time invitations.
PRAGMA foreign_keys = ON;
INSERT INTO companies (id,name,slug) VALUES
  ('test-company-a','Test A','test-a'),
  ('test-company-b','Test B','test-b');
INSERT INTO users (id,email,password_hash,full_name) VALUES
  ('test-user-a','a@example.test','test-hash','Owner A'),
  ('test-user-b','b@example.test','test-hash','Owner B'),
  ('test-cleaner-a','cleaner@example.test','test-hash','Cleaner A'),
  ('test-invitee','invitee@example.test','test-hash','Invitee');
INSERT INTO company_members (id,company_id,user_id,role) VALUES
  ('test-member-a','test-company-a','test-user-a','owner'),
  ('test-member-a-b','test-company-b','test-user-a','manager'),
  ('test-member-b','test-company-b','test-user-b','owner'),
  ('test-cleaner-member-a','test-company-a','test-cleaner-a','cleaner');
INSERT INTO customers (id,company_id,name) VALUES
  ('test-customer-a','test-company-a','Customer A'),
  ('test-customer-b','test-company-b','Customer B');
INSERT INTO orders (id,company_id,created_by,assigned_to,status,amount_rub) VALUES
  ('test-order-a','test-company-a','test-user-a','test-cleaner-member-a','scheduled',1000),
  ('test-order-b','test-company-b','test-user-b',NULL,'new',2000);
INSERT INTO sessions (id,user_id,active_company_id,token_hash,expires_at) VALUES
  ('test-session-a','test-user-a','test-company-a','hash-a','2099-01-01T00:00:00Z'),
  ('test-session-b','test-user-a','test-company-b','hash-b','2099-01-01T00:00:00Z');
INSERT INTO company_settings (company_id,settings_json,updated_by) VALUES ('test-company-a','{"rates":{"regular":90}}','test-user-a');
INSERT INTO company_settings (company_id,settings_json,updated_by) VALUES ('test-company-b','{"rates":{"regular":120}}','test-user-b');
INSERT INTO invitations (id,company_id,email,role,token_hash,invited_by,expires_at)
VALUES ('test-invite','test-company-a','invitee@example.test','manager','test-token-hash','test-user-a','2099-01-01T00:00:00Z');
UPDATE invitations SET accepted_at='2026-01-01T00:00:00Z'
WHERE id='test-invite' AND accepted_at IS NULL AND expires_at>'2025-01-01T00:00:00Z';
INSERT INTO company_members (id,company_id,user_id,role,status)
SELECT 'test-invite-member',company_id,'test-invitee',role,'active'
FROM invitations WHERE id='test-invite' AND accepted_at='2026-01-01T00:00:00Z'
ON CONFLICT(company_id,user_id) DO UPDATE SET role=excluded.role,status='active',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
CREATE TEMP TABLE _assertions (ok INTEGER NOT NULL CHECK (ok=1));
INSERT INTO _assertions SELECT COUNT(*)=1 FROM customers WHERE company_id='test-company-a';
INSERT INTO _assertions SELECT COUNT(*)=2 FROM company_settings;
INSERT INTO _assertions SELECT settings_json LIKE '%90%' FROM company_settings WHERE company_id='test-company-a';
INSERT INTO _assertions SELECT COUNT(*)=1 FROM orders WHERE company_id='test-company-a' AND assigned_to='test-cleaner-member-a';
INSERT INTO _assertions SELECT COUNT(*)=1 FROM company_members WHERE company_id='test-company-a' AND role='cleaner' AND status='active';
INSERT INTO _assertions SELECT COUNT(DISTINCT active_company_id)=2 FROM sessions s JOIN company_members cm ON cm.user_id=s.user_id AND cm.company_id=s.active_company_id WHERE s.user_id='test-user-a';
INSERT INTO _assertions SELECT COUNT(*)=1 FROM company_members WHERE company_id='test-company-a' AND user_id='test-invitee' AND role='manager';
UPDATE sessions SET active_company_id='test-company-b' WHERE id='test-session-a' AND user_id='test-user-a';
INSERT INTO _assertions SELECT COUNT(*)=2 FROM sessions WHERE user_id='test-user-a' AND active_company_id='test-company-b';
UPDATE invitations SET accepted_at='2026-01-02T00:00:00Z' WHERE id='test-invite' AND accepted_at IS NULL;
INSERT INTO _assertions SELECT changes()=0;
