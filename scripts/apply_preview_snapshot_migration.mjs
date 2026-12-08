const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const databaseId = process.env.CLOUDFLARE_D1_DATABASE_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;

if (!accountId || !databaseId || !token) {
  throw new Error(
    "Missing GitHub Actions secrets: configure CLOUDFLARE_API_TOKEN with D1 Read/Edit permissions. The Preview database ID and account ID are supplied by the workflow."
  );
}

const expectedDatabaseName = "cleaningcalc-v2-preview";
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
    throw new Error("D1 rejected a SQL statement");
  }
  return first?.results || [];
}

// Refuse to run unless the exact dedicated Preview database is selected.
const database = await cloudflare(
  `/accounts/${accountId}/d1/database/${databaseId}`,
);
if (database?.name !== expectedDatabaseName || database?.uuid !== databaseId) {
  throw new Error(
    `Safety stop: expected ${expectedDatabaseName} (${databaseId}), received ${database?.name || "unknown"} (${database?.uuid || "unknown"})`,
  );
}
console.log(`Verified target database: ${database.name} (${database.uuid})`);

const columns = await query("PRAGMA table_info(calculations)");
if (!columns.length) {
  throw new Error("Safety stop: calculations table is missing from the Preview database");
}

const existingColumns = new Set(columns.map((column) => column.name));
const requiredColumns = [
  ["client_name_snapshot", "TEXT"],
  ["client_phone_snapshot", "TEXT"],
  ["client_city_snapshot", "TEXT"],
];

for (const [name, type] of requiredColumns) {
  if (existingColumns.has(name)) {
    console.log(`Already present: calculations.${name}`);
    continue;
  }
  await query(`ALTER TABLE calculations ADD COLUMN ${name} ${type}`);
  console.log(`Added: calculations.${name}`);
}

await query(`CREATE TRIGGER IF NOT EXISTS prevent_calculation_contact_snapshot_update
BEFORE UPDATE OF client_name_snapshot, client_phone_snapshot, client_city_snapshot ON calculations
WHEN OLD.client_name_snapshot IS NOT NEW.client_name_snapshot
  OR OLD.client_phone_snapshot IS NOT NEW.client_phone_snapshot
  OR OLD.client_city_snapshot IS NOT NEW.client_city_snapshot
BEGIN
  SELECT RAISE(ABORT, 'calculation_contact_snapshot_is_immutable');
END`);
console.log("Ensured immutable calculation contact snapshot trigger");

const verifiedColumns = new Set(
  (await query("PRAGMA table_info(calculations)")).map((column) => column.name),
);
const verifiedTriggers = await query(
  "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'prevent_calculation_contact_snapshot_update'",
);
const missingColumns = requiredColumns.map(([name]) => name).filter((name) => !verifiedColumns.has(name));
if (missingColumns.length || !verifiedTriggers.length) {
  throw new Error(
    `Preview migration verification failed. Missing columns: ${missingColumns.join(", ") || "none"}; trigger present: ${Boolean(verifiedTriggers.length)}`,
  );
}

console.log("Preview D1 migration 0011 applied and verified.");
