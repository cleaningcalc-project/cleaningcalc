import { readFileSync } from "node:fs";
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const databaseId = process.env.CLOUDFLARE_D1_DATABASE_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;

const expectedAccountId = "81ba1de7120a8a8d7fd3fd1f31d42110";
const expectedDatabaseId = "96778c5f-91bb-42ef-ba82-c03cb024cf5a";
const expectedDatabaseName = "cleaningcalc-v2-preview";

if (!accountId || !databaseId || !token) {
  throw new Error(
    "Missing GitHub Actions secrets: configure CLOUDFLARE_API_TOKEN with D1 Read/Edit permissions. The Preview database ID and account ID are supplied by the workflow."
  );
}
if (accountId !== expectedAccountId || databaseId !== expectedDatabaseId) {
  throw new Error(
    `Safety stop: this migration is restricted to Preview account ${expectedAccountId} and database ${expectedDatabaseId}.`
  );
}

const base = "https://api.cloudflare.com/client/v4";
const headers = {
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
};

async function cloudflare(path, options = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) {
    const errors = (body?.errors || []).map((item) => item.message).join("; ");
    throw new Error(`Cloudflare API request failed (${response.status}): ${errors || "unknown error"}`);
  }
  return body.result;
}

async function query(sql) {
  const result = await cloudflare(
    `/accounts/${accountId}/d1/database/${databaseId}/query`,
    { method: "POST", body: JSON.stringify({ sql }) },
  );
  const first = Array.isArray(result) ? result[0] : result;
  if (first?.success === false) {
    throw new Error(`D1 rejected SQL: ${sql.slice(0, 120)}`);
  }
  return first?.results || [];
}

// Refuse to run unless the exact dedicated Preview database is selected.
const database = await cloudflare(
  `/accounts/${accountId}/d1/database/${databaseId}`,
);
if (
  database?.name !== expectedDatabaseName ||
  database?.uuid !== expectedDatabaseId ||
  database?.uuid !== databaseId
) {
  throw new Error(
    `Safety stop: expected ${expectedDatabaseName} (${expectedDatabaseId}), received ${database?.name || "unknown"} (${database?.uuid || "unknown"})`,
  );
}
console.log(`Verified target database: ${database.name} (${database.uuid})`);

const requiredTables = [
  "calculations",
  "orders",
  "order_payments",
  "order_payment_reversals",
  "auth_rate_limits",
];
const existingTables = new Set(
  (await query("SELECT name FROM sqlite_master WHERE type = 'table'")).map((row) => row.name),
);
const missingTables = requiredTables.filter((name) => !existingTables.has(name));
// public_quote_links is created by migration 0013 below; it must not be a precondition.
if (missingTables.length) {
  throw new Error(`Safety stop: required Preview tables are missing: ${missingTables.join(", ")}`);
}

async function ensureColumn(table, column, type) {
  const columns = await query(`PRAGMA table_info(${table})`);
  if (!columns.some((item) => item.name === column)) {
    await query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    console.log(`Added: ${table}.${column}`);
  } else {
    console.log(`Already present: ${table}.${column}`);
  }
}

// Enable shared reminder state after both columns exist, including on retries.
await ensureColumn("orders", "reminder_sent_at", "INTEGER");
await ensureColumn("orders", "reminder_revision", "INTEGER NOT NULL DEFAULT 0");
await query(`CREATE TRIGGER IF NOT EXISTS reset_visit_reminder
AFTER UPDATE OF scheduled_at, duration_minutes, status ON orders
WHEN OLD.scheduled_at IS NOT NEW.scheduled_at
  OR OLD.duration_minutes IS NOT NEW.duration_minutes
  OR (NEW.status NOT IN ('new','assigned') AND OLD.status IS NOT NEW.status)
BEGIN
  UPDATE orders SET reminder_sent_at = NULL, reminder_revision = reminder_revision + 1
   WHERE company_id = NEW.company_id AND id = NEW.id;
END;`);

// Migration 0009: idempotency key for safe retries of payment writes.
await ensureColumn("order_payments", "idempotency_key", "TEXT");

// Migration 0010: bounded cleanup of expired rate-limit buckets.
await query(
  "CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_window_started ON auth_rate_limits(window_started_at)",
);

// Migration 0012: idempotency key for safe retries of order creation.
await ensureColumn("orders", "idempotency_key", "TEXT");
await ensureColumn("orders", "duration_minutes", "INTEGER CHECK (duration_minutes IS NULL OR (typeof(duration_minutes) = 'integer' AND duration_minutes BETWEEN 1 AND 1440))");
await query(
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_company_idempotency ON orders(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL",
);

// Migration 0009: one payment per company/idempotency key, allowing legacy NULL keys.
await query(
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_order_payments_company_idempotency ON order_payments(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL",
);

// Migration 0013: expiring, revocable public quote links. Tokens are stored only as SHA-256 hashes.
await query(`CREATE TABLE IF NOT EXISTS public_quote_links (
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
)`);
await query("CREATE INDEX IF NOT EXISTS idx_public_quote_links_company ON public_quote_links(company_id, calculation_id, created_at DESC)");
await query("CREATE INDEX IF NOT EXISTS idx_public_quote_links_expiry ON public_quote_links(expires_at)");

// Migration 0008: append-only payment and reversal ledger.
const ledgerTriggers = [
  `CREATE TRIGGER IF NOT EXISTS prevent_order_payment_update
   BEFORE UPDATE ON order_payments
   BEGIN SELECT RAISE(ABORT, 'order_payments_are_immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS prevent_order_payment_delete
   BEFORE DELETE ON order_payments
   BEGIN SELECT RAISE(ABORT, 'order_payments_are_immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS prevent_order_payment_reversal_update
   BEFORE UPDATE ON order_payment_reversals
   BEGIN SELECT RAISE(ABORT, 'order_payment_reversals_are_immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS prevent_order_payment_reversal_delete
   BEFORE DELETE ON order_payment_reversals
   BEGIN SELECT RAISE(ABORT, 'order_payment_reversals_are_immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS prevent_order_delete_with_payments
   BEFORE DELETE ON orders
   WHEN EXISTS (
     SELECT 1 FROM order_payments
      WHERE company_id = OLD.company_id AND order_id = OLD.id
   )
   BEGIN SELECT RAISE(ABORT, 'orders_with_payment_history_cannot_be_deleted'); END`,
];
for (const sql of ledgerTriggers) await query(sql);

// Migrations 0014–0016: SaaS subscription catalogue and provider event ordering.
await query(`CREATE TABLE IF NOT EXISTS subscription_plans (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  price_monthly_rub INTEGER CHECK (price_monthly_rub IS NULL OR price_monthly_rub >= 0),
  price_yearly_rub INTEGER CHECK (price_yearly_rub IS NULL OR price_yearly_rub >= 0),
  currency TEXT NOT NULL DEFAULT 'RUB' CHECK (currency = 'RUB'),
  max_active_seats INTEGER CHECK (max_active_seats IS NULL OR max_active_seats >= 1),
  max_orders_per_period INTEGER CHECK (max_orders_per_period IS NULL OR max_orders_per_period >= 0),
  features_json TEXT NOT NULL DEFAULT '{}',
  is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
)`);
await query(`CREATE TABLE IF NOT EXISTS company_subscriptions (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL UNIQUE,
  plan_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('trialing', 'active', 'past_due', 'canceled', 'expired')),
  trial_started_at INTEGER,
  trial_ends_at INTEGER,
  current_period_started_at INTEGER,
  current_period_ends_at INTEGER,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (cancel_at_period_end IN (0, 1)),
  provider TEXT,
  provider_customer_id TEXT,
  provider_subscription_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (trial_ends_at IS NULL OR trial_started_at IS NULL OR trial_ends_at >= trial_started_at),
  CHECK (current_period_ends_at IS NULL OR current_period_started_at IS NULL OR current_period_ends_at >= current_period_started_at),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE RESTRICT,
  FOREIGN KEY (plan_id) REFERENCES subscription_plans(id) ON DELETE RESTRICT
)`);
await query("CREATE UNIQUE INDEX IF NOT EXISTS idx_company_subscriptions_provider_id ON company_subscriptions(provider, provider_subscription_id) WHERE provider_subscription_id IS NOT NULL");
await query("CREATE INDEX IF NOT EXISTS idx_company_subscriptions_status_period ON company_subscriptions(status, current_period_ends_at)");
await query(`CREATE TABLE IF NOT EXISTS subscription_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  company_id TEXT,
  event_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  processing_status TEXT NOT NULL DEFAULT 'received' CHECK (processing_status IN ('received', 'processed', 'ignored', 'failed')),
  received_at INTEGER NOT NULL DEFAULT (unixepoch()),
  processed_at INTEGER,
  UNIQUE (provider, provider_event_id),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE SET NULL
)`);
await query("CREATE INDEX IF NOT EXISTS idx_subscription_events_company_received ON subscription_events(company_id, received_at DESC)");
await ensureColumn("company_subscriptions", "provider_event_at", "INTEGER");
await ensureColumn("company_subscriptions", "last_provider_event_id", "TEXT");

// Migration 0011: immutable contact snapshot for every newly saved calculation.
await ensureColumn("calculations", "client_name_snapshot", "TEXT");
await ensureColumn("calculations", "client_phone_snapshot", "TEXT");
await ensureColumn("calculations", "client_city_snapshot", "TEXT");
await query(`CREATE TRIGGER IF NOT EXISTS prevent_calculation_contact_snapshot_update
BEFORE UPDATE OF client_name_snapshot, client_phone_snapshot, client_city_snapshot ON calculations
WHEN OLD.client_name_snapshot IS NOT NEW.client_name_snapshot
  OR OLD.client_phone_snapshot IS NOT NEW.client_phone_snapshot
  OR OLD.client_city_snapshot IS NOT NEW.client_city_snapshot
BEGIN
  SELECT RAISE(ABORT, 'calculation_contact_snapshot_is_immutable');
END`);

// Migration 0017 keeps legacy rows and protects new reversal retries.
await ensureColumn("order_payment_reversals", "idempotency_key", "TEXT");
await query("CREATE UNIQUE INDEX IF NOT EXISTS idx_order_payment_reversals_company_idempotency ON order_payment_reversals(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL");
const reversalIndex = (await query("PRAGMA index_list(order_payment_reversals)"))
  .find(row => row.name === "idx_order_payment_reversals_company_idempotency");
if (!reversalIndex?.unique || !reversalIndex.partial ||
    (await query("PRAGMA index_info(idx_order_payment_reversals_company_idempotency)")).map(row => row.name).join(",") !== "company_id,idempotency_key") {
  throw new Error("Missing or incompatible reversal retry index");
}

// Migration 0018 adds nullable columns and leaves existing customers unchanged.
await ensureColumn("customers", "address", "TEXT");
await ensureColumn("customers", "notes", "TEXT");
const customerColumns = await query("PRAGMA table_info(customers)");
for (const name of ["address", "notes"]) {
  if (!customerColumns.some(column => column.name === name && column.type.toUpperCase() === "TEXT")) {
    throw new Error("Missing or incompatible private customer field");
  }
}

const trialMigration = readFileSync(new URL("../migrations/20261223_signup_trials.sql", import.meta.url), "utf8");
for (const statement of trialMigration.split("-- next statement")) await query(statement.trim());

const calculationColumns = new Set(
  (await query("PRAGMA table_info(calculations)")).map((column) => column.name),
);
const paymentColumns = new Set(
  (await query("PRAGMA table_info(order_payments)")).map((column) => column.name),
);
const triggerNames = new Set(
  (await query("SELECT name FROM sqlite_master WHERE type = 'trigger'")).map((row) => row.name),
);
const indexNames = new Set([
  ...(await query("PRAGMA index_list(auth_rate_limits)")).map((row) => row.name),
  ...(await query("PRAGMA index_list(order_payments)")).map((row) => row.name),
  ...(await query("PRAGMA index_list(orders)")).map((row) => row.name),
  ...(await query("PRAGMA index_list(public_quote_links)")).map((row) => row.name),
]);
await query(`CREATE TABLE IF NOT EXISTS company_calculators (
  company_id TEXT PRIMARY KEY NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL UNIQUE,
  published_at INTEGER NOT NULL DEFAULT (unixepoch())
);`);
await query(`CREATE TABLE IF NOT EXISTS calculator_leads (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 request_id TEXT NOT NULL,
 contact_name TEXT NOT NULL,
 phone TEXT NOT NULL,
 details TEXT NOT NULL,
 amount INTEGER NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 handled_at INTEGER,
 UNIQUE(company_id,request_id)
)`);
await query(`CREATE INDEX IF NOT EXISTS calculator_leads_inbox ON calculator_leads(company_id,handled_at,id);`);
await query(`CREATE TABLE IF NOT EXISTS quote_responses (
  link_id TEXT PRIMARY KEY NOT NULL REFERENCES public_quote_links(id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK(decision IN ('interested','changes')),
  responded_at INTEGER NOT NULL DEFAULT (unixepoch())
);`);
await query(`CREATE TABLE IF NOT EXISTS quote_response_reads (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  link_id TEXT NOT NULL REFERENCES quote_responses(link_id) ON DELETE CASCADE,
  read_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (user_id,link_id)
);`);
await query(`CREATE TABLE IF NOT EXISTS quote_response_owners (
  link_id TEXT PRIMARY KEY NOT NULL REFERENCES quote_responses(link_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision TEXT NOT NULL,
  finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0,1))
);`);
await query(`CREATE TABLE IF NOT EXISTS lead_mail_preferences (
 company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
 PRIMARY KEY(company_id,user_id)
);`);
const finalTables = new Set((await query("SELECT name FROM sqlite_master WHERE type = 'table'")).map((row) => row.name));
const requiredFinalTables = [...requiredTables, "quote_response_owners", "quote_response_reads", "quote_responses", "lead_mail_preferences", "calculator_leads", "company_calculators", "public_quote_links", "subscription_plans", "company_subscriptions", "subscription_events"];
const missingFinalTables = requiredFinalTables.filter((name) => !finalTables.has(name));
const requiredCalculationColumns = [
  "client_name_snapshot",
  "client_phone_snapshot",
  "client_city_snapshot",
];
const requiredPaymentColumns = ["idempotency_key"];
const requiredOrderColumns = ["idempotency_key", "duration_minutes", "reminder_sent_at", "reminder_revision"];
const requiredTriggers = [
  "activate_verified_signup_trial",
  "reset_visit_reminder",
  "prevent_order_payment_update",
  "prevent_order_payment_delete",
  "prevent_order_payment_reversal_update",
  "prevent_order_payment_reversal_delete",
  "prevent_order_delete_with_payments",
  "prevent_calculation_contact_snapshot_update",
];
const requiredIndexes = [
  "idx_auth_rate_limits_window_started",
  "idx_order_payments_company_idempotency",
  "idx_orders_company_idempotency",
  "idx_public_quote_links_company",
  "idx_public_quote_links_expiry",
];
const subscriptionColumns = new Set((await query("PRAGMA table_info(company_subscriptions)")).map((column) => column.name));
const missingSubscriptionColumns = ["provider_event_at", "last_provider_event_id"].filter((name) => !subscriptionColumns.has(name));
const missingCalculationColumns = requiredCalculationColumns.filter((name) => !calculationColumns.has(name));
const missingPaymentColumns = requiredPaymentColumns.filter((name) => !paymentColumns.has(name));
const orderColumns = new Set((await query("PRAGMA table_info(orders)")).map((column) => column.name));
const missingOrderColumns = requiredOrderColumns.filter((name) => !orderColumns.has(name));
const missingTriggers = requiredTriggers.filter((name) => !triggerNames.has(name));
const missingIndexes = requiredIndexes.filter((name) => !indexNames.has(name));

if (
  missingFinalTables.length ||
  missingSubscriptionColumns.length ||
  missingCalculationColumns.length ||
  missingPaymentColumns.length ||
  missingOrderColumns.length ||
  missingTriggers.length ||
  missingIndexes.length
) {
  throw new Error(
    `Preview migration verification failed: ${JSON.stringify({
      missingFinalTables,
      missingSubscriptionColumns,
      missingCalculationColumns,
      missingPaymentColumns,
      missingOrderColumns,
      missingTriggers,
      missingIndexes,
    })}`,
  );
}

console.log("Preview D1 migrations 0008–0019 with visit reminders and lead email preferences applied and verified.");
