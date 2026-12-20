import { DatabaseSync } from "node:sqlite";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));

export function pilotPath(env) {
  if (!isAbsolute(env.SQLITE_PATH || "")) throw Error("Set an absolute SQLITE_PATH for the pilot");
  const path = resolve(env.SQLITE_PATH);
  const dir = lstatSync(dirname(path));
  if (!dir.isDirectory() || (dir.mode & 0o077)) throw Error("Use a private database directory (0700)");
  return path;
}

export function requireExisting(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || !stat.size || (stat.mode & 0o077)) {
    throw Error("Expected an existing private database file (0600)");
  }
}

export function releaseMigrations() {
  const files = readdirSync(migrations).filter(name => /^\d+_.*\.sql$/.test(name)).sort();
  if (!files.length) throw Error("Missing migration files");
  return files.map(name => ({ name, sql:readFileSync(resolve(migrations,name),"utf8") }));
}

function schema(db) {
  return JSON.stringify(db.prepare(`SELECT type,name,sql FROM sqlite_master
    WHERE name NOT GLOB 'sqlite_*' AND name <> '_schema_migrations' ORDER BY type,name`).all());
}

// Compare the actual tables, indexes and triggers, even if the ledger looks complete.
export function checkRelease(db, files, allowPending=false) {
  const applied = db.prepare("SELECT filename FROM _schema_migrations ORDER BY filename").all();
  if (!applied.length || applied.some((row,i)=>row.filename !== files[i]?.name)) {
    throw Error("Unexpected migration history. Refusing to modify this database");
  }
  if (!allowPending && applied.length !== files.length) throw Error("Run pilot:upgrade before starting this release");
  const expected = new DatabaseSync(":memory:");
  try {
    for (const file of files.slice(0,applied.length)) expected.exec(file.sql);
    if (schema(expected)!==schema(db)) throw Error("Database schema differs from the release history");
  } finally { expected.close(); }
  if (db.prepare("PRAGMA quick_check").get().quick_check!=="ok" || db.prepare("PRAGMA foreign_key_check").get()) {
    throw Error("SQLite consistency check failed");
  }
  return files.slice(applied.length);
}

export function verifyPilot(env) {
  const path = pilotPath(env);
  requireExisting(path);
  const db = new DatabaseSync(path,{readOnly:true});
  try {
    checkRelease(db,releaseMigrations());
    const code=env.SIGNUP_TRIAL_PLAN, days=env.SIGNUP_TRIAL_DAYS;
    if (code!=null || days!=null) {
      if (!/^[a-z0-9][a-z0-9_-]{1,39}$/i.test(code||"") || !/^[1-9]\d{0,2}$/.test(days||"") ||
          Number(days)>365 || !db.prepare("SELECT 1 FROM subscription_plans WHERE code=? AND is_active=1").get(code)) {
        throw Error("Invalid signup trial configuration or inactive plan");
      }
    }
  } finally { db.close(); }
}
