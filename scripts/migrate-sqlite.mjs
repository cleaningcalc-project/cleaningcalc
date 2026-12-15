import { DatabaseSync } from "node:sqlite";
import { readdir, readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const databasePath = process.env.SQLITE_PATH || "./data/cleaningcalc.sqlite";
if (databasePath !== ":memory:") {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dirname(resolve(databasePath)), { recursive: true, mode: 0o700 });
}
const db = new DatabaseSync(databasePath);
db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
const migrationLedger = db.prepare(
  "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = '_schema_migrations'"
).get();
if (!migrationLedger) {
  const existingTables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map(row => row.name);
  if (existingTables.length) {
    db.close();
    throw new Error(
      `Refusing to apply the full migration chain to a non-empty database without _schema_migrations (found: ${existingTables.join(", ")}). Create a fresh SQLite database and perform a separately reviewed data import.`
    );
  }
}
db.exec(`CREATE TABLE IF NOT EXISTS _schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)`);
try {
  const directory = resolve(ROOT, "migrations");
  const files = (await readdir(directory)).filter(name => /^\d+_.*\.sql$/.test(name)).sort();
  for (const filename of files) {
    const alreadyApplied = db.prepare("SELECT 1 AS applied FROM _schema_migrations WHERE filename = ?").get(filename);
    if (alreadyApplied) continue;
    const sql = await readFile(resolve(directory, filename), "utf8");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO _schema_migrations (filename) VALUES (?)").run(filename);
      db.exec("COMMIT");
      console.log(`Applied ${filename}`);
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`Migration failed: ${filename}: ${error.message}`, { cause: error });
    }
  }
  console.log(`SQLite schema is up to date (${files.length} migration files).`);
} finally {
  db.close();
}
