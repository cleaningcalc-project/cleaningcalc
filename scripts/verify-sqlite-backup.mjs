import { DatabaseSync } from "node:sqlite";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

const input = process.argv[2];
if (!input) {
  console.error("Usage: node scripts/verify-sqlite-backup.mjs <backup.sqlite>");
  process.exitCode = 2;
} else {
  const path = resolve(input);
  const info = await stat(path);
  if (!info.isFile() || info.size === 0) throw new Error("Backup file is missing or empty");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
    if (integrity !== "ok") throw new Error(`SQLite integrity_check failed: ${integrity}`);
    const foreignKeyErrors = db.prepare("PRAGMA foreign_key_check").all();
    if (foreignKeyErrors.length) throw new Error(`Backup has ${foreignKeyErrors.length} foreign-key violations`);

    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    for (const table of ["companies", "users", "orders", "subscription_plans", "company_subscriptions", "subscription_events"]) {
      if (!tables.has(table)) throw new Error(`Backup is missing required table: ${table}`);
    }
    const companyColumns = new Set(db.prepare("PRAGMA table_info(company_subscriptions)").all().map(row => row.name));
    for (const column of ["provider_event_at", "last_provider_event_id"]) {
      if (!companyColumns.has(column)) throw new Error(`Backup is missing required column: company_subscriptions.${column}`);
    }

    console.log(JSON.stringify({
      file: path,
      bytes: info.size,
      integrity: "ok",
      foreignKeyViolations: 0,
      requiredSchema: "present",
      mode: "read-only verification; source unchanged",
    }, null, 2));
  } finally {
    db.close();
  }
}
