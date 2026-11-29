-- Minimal D1 schema smoke test: tenant boundaries and role constraints.
PRAGMA foreign_keys = ON;
INSERT INTO companies (id,name,slug) VALUES
  ('test-company-a','Test A','test-a'),
  ('test-company-b','Test B','test-b');
INSERT INTO users (id,email,password_hash,full_name) VALUES
  ('test-user-a','a@example.test','test-hash','Owner A'),
  ('test-user-b','b@example.test','test-hash','Owner B'),
  ('test-cleaner-a','cleaner@example.test','test-hash','Cleaner A');
INSERT INTO company_members (id,company_id,user_id,role) VALUES
  ('test-member-a','test-company-a','test-user-a','owner'),
  ('test-member-b','test-company-b','test-user-b','owner'),
  ('test-cleaner-member-a','test-company-a','test-cleaner-a','cleaner');
INSERT INTO customers (id,company_id,name) VALUES
  ('test-customer-a','test-company-a','Customer A'),
  ('test-customer-b','test-company-b','Customer B');
INSERT INTO orders (id,company_id,created_by,assigned_to,status,amount_rub) VALUES
  ('test-order-a','test-company-a','test-user-a','test-cleaner-member-a','scheduled',1000),
  ('test-order-b','test-company-b','test-user-b',NULL,'new',2000);
CREATE TEMP TABLE _assertions (ok INTEGER NOT NULL CHECK (ok=1));
INSERT INTO _assertions SELECT COUNT(*)=1 FROM customers WHERE company_id='test-company-a';
INSERT INTO _assertions SELECT COUNT(*)=1 FROM orders WHERE company_id='test-company-a' AND assigned_to='test-cleaner-member-a';
INSERT INTO _assertions SELECT COUNT(*)=1 FROM company_members WHERE company_id='test-company-a' AND role='cleaner' AND status='active';
