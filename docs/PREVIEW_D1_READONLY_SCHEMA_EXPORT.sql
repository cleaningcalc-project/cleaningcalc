-- READ-ONLY schema export for the isolated Cloudflare Preview D1 database.
-- Run in Cloudflare Dashboard > Workers & Pages > D1 > cleaningcalc-saas-test > Console.
-- These statements read sqlite_master and d1_migrations only. They do not read
-- customer/user rows and do not modify schema or data.
--
-- Query 1: complete application table and index DDL, including constraints,
-- foreign keys, defaults, collations, and partial-index predicates.
SELECT
  type,
  name,
  tbl_name,
  sql
FROM sqlite_master
WHERE type IN ('table', 'index')
  AND name NOT LIKE 'sqlite_%'
  AND name <> '_cf_KV'
ORDER BY type, name;

-- Query 2: exact applied migration history (names and timestamps only).
SELECT id, name, applied_at
FROM d1_migrations
ORDER BY id;

-- Optional focused checks if the Console truncates the first result:
-- PRAGMA table_info(companies);
-- PRAGMA table_info(users);
-- PRAGMA table_info(company_members);
-- PRAGMA table_info(invitations);
-- PRAGMA table_info(customers);
-- PRAGMA table_info(quotes);
-- PRAGMA table_info(orders);
-- PRAGMA table_info(sessions);
-- PRAGMA table_info(audit_logs);
-- PRAGMA table_info(auth_rate_limits);
-- PRAGMA table_info(company_settings);
-- PRAGMA table_info(password_reset_tokens);
-- PRAGMA foreign_key_list(companies);
-- PRAGMA foreign_key_list(users);
-- PRAGMA foreign_key_list(company_members);
-- PRAGMA foreign_key_list(invitations);
-- PRAGMA foreign_key_list(customers);
-- PRAGMA foreign_key_list(quotes);
-- PRAGMA foreign_key_list(orders);
-- PRAGMA foreign_key_list(sessions);
-- PRAGMA foreign_key_list(audit_logs);
-- PRAGMA foreign_key_list(auth_rate_limits);
-- PRAGMA foreign_key_list(company_settings);
-- PRAGMA foreign_key_list(password_reset_tokens);
