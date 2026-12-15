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
db.exec(`CREATE TABLE IF NOT EXISTS _schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)`);
try {
  const directory = resolve(ROOT, "migrations");
  const files = (await readdir(directory)).filter(name => /^\d+_.*\.sql$/.test(name)).sort();
  for (const filename of files) {
    const sql = await readFile(resolve(directory, filename), "utf8");
    // Serialize the applied-check and migration itself. Checking before the
    // write lock lets two simultaneous startup processes both decide to run
    // the same migration.
    db.exec("BEGIN IMMEDIATE");
    try {
      const alreadyApplied = db.prepare(
        "SELECT 1 AS applied FROM _schema_migrations WHERE filename = ?"
      ).get(filename);
      if (alreadyApplied) {
        db.exec("COMMIT");
        continue;
      }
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
