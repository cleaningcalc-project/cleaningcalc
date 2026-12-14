import { DatabaseSync } from "node:sqlite";
import { mkdir, chmod, stat } from "node:fs/promises";
import { dirname, resolve, basename } from "node:path";
import { randomBytes } from "node:crypto";

const sourcePath = resolve(process.env.SQLITE_PATH || "./data/cleaningcalc.sqlite");
const requestedOutput = process.argv[2];
const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
const suffix = randomBytes(4).toString("hex");
const outputPath = resolve(requestedOutput || `./backups/cleaningcalc-${timestamp}-${suffix}.sqlite`);

if (sourcePath === outputPath) throw new Error("Backup destination must differ from the source database");
const sourceStat = await stat(sourcePath).catch(() => null);
if (!sourceStat?.isFile()) throw new Error(`Source SQLite database does not exist: ${sourcePath}`);
await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
try {
  await stat(outputPath);
  throw new Error(`Refusing to overwrite existing backup: ${outputPath}`);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const db = new DatabaseSync(sourcePath);
try {
  db.exec("PRAGMA busy_timeout = 10000;");
  const escapedPath = outputPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escapedPath}'`);
} finally {
  db.close();
}
await chmod(outputPath, 0o600);

const backup = new DatabaseSync(outputPath, { readOnly: true });
try {
  const integrity = backup.prepare("PRAGMA integrity_check").get();
  if (integrity?.integrity_check !== "ok") throw new Error("Backup integrity_check failed");
  const required = ["companies", "users"];
  const tables = new Set(backup.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
  for (const table of required) {
    if (!tables.has(table)) throw new Error(`Backup is missing required table: ${table}`);
  }
} finally {
  backup.close();
}

const outputStat = await stat(outputPath);
console.log(JSON.stringify({
  backup: basename(outputPath),
  path: outputPath,
  bytes: outputStat.size,
  permissions: "0600",
  integrity: "ok",
}, null, 2));
