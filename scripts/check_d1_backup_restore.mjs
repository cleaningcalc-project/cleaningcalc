import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const ACCOUNT_ID = "81ba1de7120a8a8d7fd3fd1f31d42110";
const PREVIEW_DATABASE_ID = "96778c5f-91bb-42ef-ba82-c03cb024cf5a";
const PRODUCTION_DATABASE_ID = "4f718cae-4b5a-45c1-ac98-9aeda9eb6c6b";
const API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
assert.equal(process.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT_ID, "Unexpected Cloudflare account");
assert.ok(API_TOKEN, "CLOUDFLARE_API_TOKEN is required for the D1 restore rehearsal");

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const sourceName = `cc-backup-src-${suffix}`;
const restoreName = `cc-backup-restore-${suffix}`;
const workDir = join(tmpdir(), `cleaningcalc-d1-restore-${suffix}`);
const schemaPath = join(workDir, "preview-fixture-schema.sql");
const dataPath = join(workDir, "preview-fixture-data.sql");
const sqlitePath = join(workDir, "restored-fixture.sqlite");
const sourceConfigPath = resolve(`.wrangler-backup-source-${suffix}.jsonc`);
const restoreConfigPath = resolve(`.wrangler-backup-restore-${suffix}.jsonc`);
const migrationsDir = resolve("migrations");
const expectedMigrationCount = readdirSync(migrationsDir).filter((name) => /^\d+.*\.sql$/i.test(name)).length;
const sqlLiteral = (value) => "'" + String(value).replace(/'/g, "''") + "'";

let sourceId;
let restoreId;
let primaryError;

async function cloudflareRequest(method, path, body) {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok || result.success !== true) {
    const messages = (result.errors || []).map((error) => error.message).join("; ");
    throw new Error(`Cloudflare D1 API ${method} failed (HTTP ${response.status}): ${messages || "unknown error"}`);
  }
  return result.result;
}

function wrangler(args, options = {}) {
  return execFileSync("npx", ["wrangler", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

function writeConfig(path, name, databaseId) {
  writeFileSync(path, JSON.stringify({
    name: `cleaningcalc-backup-rehearsal-${suffix}`,
    compatibility_date: "2026-12-14",
    d1_databases: [{
      binding: "DB",
      database_name: name,
      database_id: databaseId,
      migrations_dir: migrationsDir,
    }],
  }, null, 2));
}

function query(configPath, sql) {
  const output = wrangler([
    "d1", "execute", "DB", "--remote", "--config", configPath,
    "--command", sql, "--json",
  ]);
  const parsed = JSON.parse(output);
  assert.ok(Array.isArray(parsed), "Wrangler JSON query response must be an array");
  const result = parsed.find((entry) => Array.isArray(entry?.results));
  assert.ok(result, "Wrangler JSON query response did not contain results");
  return result.results;
}

function schemaObjects(configPath) {
  return query(
    configPath,
    "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations', '_schema_migrations', '_cf_KV') ORDER BY type, name"
  );
}

function dataSnapshot(configPath) {
  const rows = query(configPath, `
    SELECT
      (SELECT COUNT(*) FROM companies) AS companies,
      (SELECT COUNT(*) FROM users) AS users,
      (SELECT COUNT(*) FROM company_memberships) AS memberships,
      (SELECT COUNT(*) FROM company_settings) AS company_settings,
      (SELECT COUNT(*) FROM customers) AS customers,
      (SELECT COUNT(*) FROM calculations) AS calculations,
      (SELECT COUNT(*) FROM orders) AS orders,
      (SELECT COUNT(*) FROM order_events) AS order_events,
      (SELECT COUNT(*) FROM order_payments) AS order_payments,
      (SELECT COUNT(*) FROM order_payment_reversals) AS payment_reversals,
      (SELECT COUNT(*) FROM public_quote_links) AS public_quote_links,
      (SELECT COUNT(*) FROM sessions) AS sessions,
      (SELECT COUNT(*) FROM invitations) AS invitations,
      (SELECT COUNT(*) FROM email_verification_tokens) AS verification_tokens,
      (SELECT COUNT(*) FROM password_reset_tokens) AS password_reset_tokens,
      (SELECT COUNT(*) FROM auth_rate_limits) AS auth_rate_limits,
      (SELECT COUNT(*) FROM d1_migrations) AS migrations,
      (SELECT SUM(amount) FROM order_payments) AS payment_total,
      (SELECT reason FROM order_payment_reversals LIMIT 1) AS reversal_reason,
      (SELECT client_phone_snapshot FROM calculations WHERE id = 'backup-calc-a') AS snapshot_phone
  `);
  assert.equal(rows.length, 1, "Expected one backup data summary row");
  return rows[0];
}

async function createDatabase(name) {
  const result = await cloudflareRequest("POST", `/accounts/${ACCOUNT_ID}/d1/database`, { name, primary_location_hint: "weur" });
  assert.ok(result?.uuid, "Cloudflare did not return a D1 database UUID");
  assert.notEqual(result.uuid, PREVIEW_DATABASE_ID, "Refusing to use Preview D1 as a temporary restore database");
  assert.notEqual(result.uuid, PRODUCTION_DATABASE_ID, "Refusing to use Production D1 as a temporary restore database");
  return result.uuid;
}

const seedSql = [
  "INSERT INTO companies (id, name, city, phone) VALUES ('backup-company-a', 'Backup Fixture A', 'City A', '+79990000001')",
  "INSERT INTO companies (id, name, city, phone) VALUES ('backup-company-b', 'Backup Fixture B', 'City B', '+79990000002')",
  "INSERT INTO users (id, email, password_hash, full_name, email_verified_at) VALUES ('backup-owner-a', 'backup-owner-a@example.test', 'synthetic-hash-a', 'Backup Owner A', unixepoch())",
  "INSERT INTO users (id, email, password_hash, full_name, email_verified_at) VALUES ('backup-owner-b', 'backup-owner-b@example.test', 'synthetic-hash-b', 'Backup Owner B', unixepoch())",
  "INSERT INTO users (id, email, password_hash, full_name, email_verified_at) VALUES ('backup-manager-a', 'backup-manager-a@example.test', 'synthetic-hash-c', 'Backup Manager A', unixepoch())",
  "INSERT INTO users (id, email, password_hash, full_name) VALUES ('backup-staff-a', 'backup-staff-a@example.test', 'synthetic-hash-d', 'Backup Staff A')",
  "INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES ('backup-company-a', 'backup-owner-a', 'owner', 1)",
  "INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES ('backup-company-a', 'backup-manager-a', 'manager', 1)",
  "INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES ('backup-company-a', 'backup-staff-a', 'executor', 0)",
  "INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES ('backup-company-b', 'backup-owner-b', 'owner', 1)",
  "INSERT INTO company_settings (company_id) VALUES ('backup-company-a')",
  "INSERT INTO company_settings (company_id) VALUES ('backup-company-b')",
  "INSERT INTO customers (id, company_id, name, phone, city, created_by) VALUES ('backup-customer-a', 'backup-company-a', 'Synthetic Client A', '+79990000003', 'City A', 'backup-owner-a')",
  "INSERT INTO customers (id, company_id, name, phone, city, created_by) VALUES ('backup-customer-b', 'backup-company-b', 'Synthetic Client B', '+79990000004', 'City B', 'backup-owner-b')",
  "INSERT INTO calculations (id, company_id, created_by, customer_id, cleaning_type, area, rooms, bathrooms, windows_count, base_amount, extras_amount, adjustment_amount, total_amount, client_name_snapshot, client_phone_snapshot, client_city_snapshot) VALUES ('backup-calc-a', 'backup-company-a', 'backup-owner-a', 'backup-customer-a', 'regular', 50, 2, 1, 0, 4500, 0, 0, 4500, 'Synthetic Client A', '+79990000003', 'City A')",
  "INSERT INTO calculations (id, company_id, created_by, customer_id, cleaning_type, area, rooms, bathrooms, windows_count, base_amount, extras_amount, adjustment_amount, total_amount, client_name_snapshot, client_phone_snapshot, client_city_snapshot) VALUES ('backup-calc-b', 'backup-company-b', 'backup-owner-b', 'backup-customer-b', 'general', 60, 2, 1, 0, 9600, 0, 0, 9600, 'Synthetic Client B', '+79990000004', 'City B')",
  "INSERT INTO orders (id, company_id, customer_id, calculation_id, created_by, status, price_amount) VALUES ('backup-order-a', 'backup-company-a', 'backup-customer-a', 'backup-calc-a', 'backup-owner-a', 'completed', 4500)",
  "INSERT INTO orders (id, company_id, customer_id, calculation_id, created_by, status, price_amount) VALUES ('backup-order-b', 'backup-company-b', 'backup-customer-b', 'backup-calc-b', 'backup-owner-b', 'completed', 9600)",
  "INSERT INTO order_events (id, company_id, order_id, actor_id, event_type, new_value) VALUES ('backup-event-a', 'backup-company-a', 'backup-order-a', 'backup-owner-a', 'created', 'completed')",
  "INSERT INTO order_events (id, company_id, order_id, actor_id, event_type, new_value) VALUES ('backup-event-b', 'backup-company-b', 'backup-order-b', 'backup-owner-b', 'created', 'completed')",
  "INSERT INTO order_payments (id, company_id, order_id, received_by, amount, payment_method) VALUES ('backup-payment-a', 'backup-company-a', 'backup-order-a', 'backup-owner-a', 2500, 'cash')",
  "INSERT INTO order_payments (id, company_id, order_id, received_by, amount, payment_method) VALUES ('backup-payment-b', 'backup-company-b', 'backup-order-b', 'backup-owner-b', 5000, 'transfer')",
  "INSERT INTO order_payment_reversals (id, company_id, payment_id, reversed_by, reason) VALUES ('backup-reversal-a', 'backup-company-a', 'backup-payment-a', 'backup-owner-a', 'Synthetic duplicate payment')",
  "INSERT INTO public_quote_links (id, company_id, calculation_id, token_hash, expires_at, created_by) VALUES ('backup-quote-a', 'backup-company-a', 'backup-calc-a', 'backup-quote-hash-a', unixepoch() + 86400, 'backup-owner-a')",
  "INSERT INTO public_quote_links (id, company_id, calculation_id, token_hash, expires_at, created_by) VALUES ('backup-quote-b', 'backup-company-b', 'backup-calc-b', 'backup-quote-hash-b', unixepoch() + 86400, 'backup-owner-b')",
  "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('backup-session-a', 'backup-owner-a', unixepoch() + 3600)",
  "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('backup-session-b', 'backup-owner-b', unixepoch() + 3600)",
  "INSERT INTO invitations (id, company_id, email, role, token_hash, invited_by, expires_at) VALUES ('backup-invitation-a', 'backup-company-a', 'backup-staff-a@example.test', 'executor', 'backup-invitation-hash', 'backup-owner-a', unixepoch() + 3600)",
  "INSERT INTO email_verification_tokens (token_hash, user_id, expires_at, invitation_id) VALUES ('backup-verification-hash', 'backup-staff-a', unixepoch() + 1800, 'backup-invitation-a')",
  "INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES ('backup-reset-hash', 'backup-owner-a', unixepoch() + 1800)",
  "INSERT INTO auth_rate_limits (bucket_key, attempts, window_started_at) VALUES ('backup-restore-test-bucket', 2, unixepoch())",
].join(";\n");

const expected = {
  companies: 2,
  users: 4,
  memberships: 4,
  company_settings: 2,
  customers: 2,
  calculations: 2,
  orders: 2,
  order_events: 2,
  order_payments: 2,
  payment_reversals: 1,
  public_quote_links: 2,
  sessions: 2,
  invitations: 1,
  verification_tokens: 1,
  password_reset_tokens: 1,
  auth_rate_limits: 1,
  migrations: expectedMigrationCount,
  payment_total: 7500,
  reversal_reason: "Synthetic duplicate payment",
  snapshot_phone: "+79990000003",
};

try {
  mkdirSync(workDir, { recursive: true });
  const source = await createDatabase(sourceName);
  sourceId = source;
  const restore = await createDatabase(restoreName);
  restoreId = restore;
  writeConfig(sourceConfigPath, sourceName, sourceId);
  writeConfig(restoreConfigPath, restoreName, restoreId);

  wrangler(["d1", "migrations", "apply", "DB", "--remote", "--force", "--config", sourceConfigPath]);
  wrangler(["d1", "execute", "DB", "--remote", "--yes", "--config", sourceConfigPath, "--command", seedSql]);

  // Export schema and data separately so all referenced unique indexes exist
  // before D1 imports rows into tables with composite foreign keys.
  wrangler(["d1", "export", "DB", "--remote", "--skip-confirmation", "--no-data", "--config", sourceConfigPath, "--output", schemaPath]);
  wrangler(["d1", "export", "DB", "--remote", "--skip-confirmation", "--no-schema", "--config", sourceConfigPath, "--output", dataPath]);
  const dumpSize = statSync(schemaPath).size + statSync(dataPath).size;
  assert.ok(statSync(schemaPath).size > 0, "D1 schema export must not be empty");
  assert.ok(statSync(dataPath).size > 0, "D1 data export must not be empty");

  wrangler(["d1", "execute", "DB", "--remote", "--yes", "--config", restoreConfigPath, "--file", schemaPath]);
  wrangler(["d1", "execute", "DB", "--remote", "--yes", "--config", restoreConfigPath, "--file", dataPath]);

  const sourceSnapshot = dataSnapshot(sourceConfigPath);
  const restoredSnapshot = dataSnapshot(restoreConfigPath);
  assert.deepEqual(restoredSnapshot, sourceSnapshot, "Restored D1 data snapshot must match the source");
  assert.deepEqual(restoredSnapshot, expected, "Restored D1 must preserve the expected synthetic tenant and ledger data");

  const sourceSchema = schemaObjects(sourceConfigPath);
  const restoredSchema = schemaObjects(restoreConfigPath);
  assert.deepEqual(restoredSchema, sourceSchema, "Restored D1 schema, indexes and triggers must match the source");

  const triggerRows = query(
    restoreConfigPath,
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('prevent_order_payment_update', 'prevent_order_payment_delete', 'prevent_order_payment_reversal_update', 'prevent_order_payment_reversal_delete', 'prevent_order_delete_with_payments', 'prevent_calculation_contact_snapshot_update') ORDER BY name"
  );
  assert.equal(triggerRows.length, 6, "Immutable payment and calculation snapshot triggers must survive restore");

  const foreignKeyViolations = query(restoreConfigPath, "PRAGMA foreign_key_check");
  assert.equal(foreignKeyViolations.length, 0, "Restored D1 must have no foreign-key violations");

  // Rehearse the actual D1 -> Node SQLite path using only synthetic fixture data.
  const sqliteEnv = { ...process.env, SQLITE_PATH: sqlitePath };
  execFileSync(process.execPath, ["scripts/migrate-sqlite.mjs"], {
    cwd: process.cwd(), env: sqliteEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const sqlite = new DatabaseSync(sqlitePath);
  try {
    const sqliteSchema = sqlite.prepare(
      "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations', '_schema_migrations', '_cf_KV') ORDER BY type, name"
    ).all().map(row => ({ type: row.type, name: row.name }));
    assert.deepEqual(sqliteSchema, sourceSchema, "Migrated Node SQLite schema, indexes and triggers must match D1");

    execFileSync(process.execPath, ["scripts/import-d1-sqlite.mjs", dataPath], {
      cwd: process.cwd(), env: sqliteEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });

    const applicationTables = sourceSchema.filter(item => item.type === "table").map(item => item.name);
    const tableCounts = {};
    for (const table of applicationTables) {
      const identifier = '"' + table.replaceAll('"', '""') + '"';
      const sourceCount = Number(query(sourceConfigPath, `SELECT COUNT(*) AS count FROM ${identifier}`)[0].count);
      const restoredCount = Number(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${identifier}`).get().count);
      assert.equal(restoredCount, sourceCount, `D1 -> SQLite row count mismatch in ${table}`);
      tableCounts[table] = restoredCount;
    }
    assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), [], "Imported SQLite data must have no foreign-key violations");
    assert.equal(sqlite.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    console.log(`D1 -> Node SQLite rehearsal passed: ${applicationTables.length} tables, ${Object.values(tableCounts).reduce((a,b)=>a+b,0)} rows, schema parity across ${sqliteSchema.length} objects.`);
  } finally {
    sqlite.close();
  }

  console.log(`Isolated D1 backup/restore passed: ${dumpSize} bytes; 2 tenants, auth records, calculations, orders, payments, reversals, quotes, ${sourceSchema.length} schema objects.`);
} catch (error) {
  primaryError = error;
  throw error;
} finally {
  for (const path of [sourceConfigPath, restoreConfigPath]) {
    try { rmSync(path, { force: true }); } catch {}
  }
  try { rmSync(workDir, { recursive: true, force: true }); } catch {}

  const cleanupErrors = [];
  for (const [name, id] of [[sourceName, sourceId], [restoreName, restoreId]]) {
    if (!id) continue;
    try {
      await cloudflareRequest("DELETE", `/accounts/${ACCOUNT_ID}/d1/database/${id}`);
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
      console.error(`Temporary D1 cleanup failed for ${name} (${id}); remove this isolated test database manually.`);
    }
  }
  if (!primaryError && cleanupErrors.length) {
    throw new AggregateError(cleanupErrors, "One or more temporary D1 databases could not be deleted");
  }
}
