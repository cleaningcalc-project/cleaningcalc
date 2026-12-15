import { DatabaseSync } from "node:sqlite";
import { copyFile, link, mkdir, chmod, stat, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomBytes } from "node:crypto";

const [backupInput, destinationInput] = process.argv.slice(2);
if (!backupInput || !destinationInput) {
  console.error("Usage: node scripts/restore-sqlite.mjs <backup.sqlite> <new-database.sqlite>");
  process.exitCode = 2;
} else {
  const backupPath = resolve(backupInput);
  const destinationPath = resolve(destinationInput);
  if (backupPath === destinationPath) throw new Error("Restore destination must differ from backup source");

  const validate = (path) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
      if (integrity !== "ok") throw new Error(`SQLite integrity_check failed: ${integrity}`);
      const fkErrors = db.prepare("PRAGMA foreign_key_check").all();
      if (fkErrors.length) throw new Error(`SQLite backup has ${fkErrors.length} foreign-key violations`);
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
      for (const table of ["companies", "users", "orders", "subscription_plans", "company_subscriptions", "subscription_events"]) {
        if (!tables.has(table)) throw new Error(`SQLite backup is missing required table: ${table}`);
      }
      const columns = new Set(db.prepare("PRAGMA table_info(company_subscriptions)").all().map(row => row.name));
      for (const column of ["provider_event_at", "last_provider_event_id"]) {
        if (!columns.has(column)) throw new Error(`SQLite backup is missing required column: company_subscriptions.${column}`);
      }
    } finally {
      db.close();
    }
  };

  const sourceInfo = await stat(backupPath);
  if (!sourceInfo.isFile() || sourceInfo.size === 0) throw new Error("Backup file is missing or empty");
  validate(backupPath);

  await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${destinationPath}.restore-${randomBytes(8).toString("hex")}.tmp`;
  try {
    // Exclusive creation prevents a pre-existing path or symlink from being followed.\n    await copyFile(backupPath, temporaryPath, constants.COPYFILE_EXCL);
    await chmod(temporaryPath, 0o600);
    validate(temporaryPath);
    // link() atomically publishes the completed file and refuses to replace an existing destination.
    await link(temporaryPath, destinationPath);
    await unlink(temporaryPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }

  const restored = await stat(destinationPath);
  console.log(JSON.stringify({
    restored: destinationPath,
    bytes: restored.size,
    permissions: "0600",
    integrity: "ok",
    foreignKeyViolations: 0,
    mode: "new file only; existing destination is never overwritten",
  }, null, 2));
}
