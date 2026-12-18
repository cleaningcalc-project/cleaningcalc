import { DatabaseSync } from "node:sqlite";
import { mkdir, chmod, stat, lstat, unlink, link } from "node:fs/promises";
import { dirname, resolve, basename } from "node:path";
import { randomBytes } from "node:crypto";

const sourcePath = resolve(process.env.SQLITE_PATH || "./data/cleaningcalc.sqlite");
const requestedOutput = process.argv[2];
const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
const suffix = randomBytes(4).toString("hex");
const backupDirectory = resolve(process.env.SQLITE_BACKUP_DIR || "./backups");
const outputPath = resolve(requestedOutput || `${backupDirectory}/cleaningcalc-${timestamp}-${suffix}.sqlite`);

if (sourcePath === outputPath) throw new Error("Backup destination must differ from the source database");
const sourceStat = await stat(sourcePath).catch(() => null);
if (!sourceStat?.isFile()) throw new Error(`Source SQLite database does not exist: ${sourcePath}`);
await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });

// Build and verify the snapshot at a unique temporary path, then publish it
// with link(). Unlike a check-then-write at outputPath, this is atomic and
// refuses to replace regular files, directories, or even dangling symlinks.
const temporaryPath = `${outputPath}.backup-${randomBytes(12).toString("hex")}.tmp`;
try {
  await lstat(outputPath).then(
    () => { throw new Error(`Refusing to overwrite existing backup: ${outputPath}`); },
    error => { if (error.code !== "ENOENT") throw error; }
  );

  const db = new DatabaseSync(sourcePath);
  try {
    db.exec("PRAGMA busy_timeout = 10000;");
    const escapedPath = temporaryPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedPath}'`);
  } finally {
    db.close();
  }
  await chmod(temporaryPath, 0o600);

  const backup = new DatabaseSync(temporaryPath, { readOnly: true });
  let backupClosed = false;
  try {
    const integrity = backup.prepare("PRAGMA integrity_check").get();
    if (integrity?.integrity_check !== "ok") throw new Error("Backup integrity_check failed");

    const foreignKeyErrors = backup.prepare("PRAGMA foreign_key_check").all();
    if (foreignKeyErrors.length) {
      throw new Error(`Backup has ${foreignKeyErrors.length} foreign-key violations`);
    }

    const requiredTables = [
      "companies", "users", "orders", "subscription_plans",
      "company_subscriptions", "subscription_events",
    ];
    const tables = new Set(backup.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'"
    ).all().map(row => row.name));
    for (const table of requiredTables) {
      if (!tables.has(table)) throw new Error(`Backup is missing required table: ${table}`);
    }

    const subscriptionColumns = new Set(backup.prepare(
      "PRAGMA table_info(company_subscriptions)"
    ).all().map(row => row.name));
    for (const column of ["provider_event_at", "last_provider_event_id"]) {
      if (!subscriptionColumns.has(column)) {
        throw new Error(`Backup is missing required column: company_subscriptions.${column}`);
      }
    }
  } finally {
    if (!backupClosed) backup.close();
  }

  // Hard-link publication is atomic and fails if outputPath appeared after
  // the initial check. The verified temporary file is already mode 0600.
  await link(temporaryPath, outputPath);
  await unlink(temporaryPath);
} catch (error) {
  await unlink(temporaryPath).catch(() => {});
  throw error;
}

const outputStat = await stat(outputPath);
console.log(JSON.stringify({
  backup: basename(outputPath),
  path: outputPath,
  bytes: outputStat.size,
  permissions: "0600",
  integrity: "ok",
}, null, 2));
