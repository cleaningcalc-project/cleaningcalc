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

// Migration 0009: idempotency key for safe retries of payment writes.
await ensureColumn("order_payments", "idempotency_key", "TEXT");

// Migration 0010: bounded cleanup of expired rate-limit buckets.
await query(
  "CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_window_started ON auth_rate_limits(window_started_at)",
);

// Migration 0012: idempotency key for safe retries of order creation.
await ensureColumn("orders", "idempotency_key", "TEXT");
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
const finalTables = new Set((await query("SELECT name FROM sqlite_master WHERE type = 'table'")).map((row) => row.name));
const requiredFinalTables = [...requiredTables, "public_quote_links"];
const missingFinalTables = requiredFinalTables.filter((name) => !finalTables.has(name));
const requiredCalculationColumns = [
  "client_name_snapshot",
  "client_phone_snapshot",
  "client_city_snapshot",
];
const requiredPaymentColumns = ["idempotency_key"];
const requiredOrderColumns = ["idempotency_key"];
const requiredTriggers = [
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
const missingCalculationColumns = requiredCalculationColumns.filter((name) => !calculationColumns.has(name));
const missingPaymentColumns = requiredPaymentColumns.filter((name) => !paymentColumns.has(name));
const orderColumns = new Set((await query("PRAGMA table_info(orders)")).map((column) => column.name));
const missingOrderColumns = requiredOrderColumns.filter((name) => !orderColumns.has(name));
const missingTriggers = requiredTriggers.filter((name) => !triggerNames.has(name));
const missingIndexes = requiredIndexes.filter((name) => !indexNames.has(name));

if (
  missingFinalTables.length ||
  missingCalculationColumns.length ||
  missingPaymentColumns.length ||
  missingOrderColumns.length ||
  missingTriggers.length ||
  missingIndexes.length
) {
  throw new Error(
    `Preview migration verification failed: ${JSON.stringify({
      missingFinalTables,
      missingCalculationColumns,
      missingPaymentColumns,
      missingOrderColumns,
      missingTriggers,
      missingIndexes,
    })}`,
  );
}

console.log("Preview D1 migrations 0008, 0009, 0010, 0011, 0012 and 0013 applied and verified.");
