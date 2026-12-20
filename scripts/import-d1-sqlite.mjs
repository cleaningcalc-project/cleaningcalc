import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { access, readFile, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const databasePath = process.env.SQLITE_PATH || "./data/cleaningcalc.sqlite";
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const files = args.filter(arg => arg !== "--dry-run");
const dumpPath = files.length === 1 && !files[0].startsWith("-") ? files[0] : null;

async function expectedSchema() {
  const directory = resolve(ROOT, "migrations");
  const filenames = (await readdir(directory)).filter(name => /^\d+_.*\.sql$/.test(name)).sort();
  const reference = new DatabaseSync(":memory:");
  try {
    for (const name of filenames) reference.exec(await readFile(resolve(directory, name), "utf8"));
    return { filenames, objects: schemaObjects(reference) };
  } finally {
    reference.close();
  }
}

function schemaObjects(database) {
  return database.prepare(`SELECT type, name, sql FROM sqlite_master
    WHERE name NOT GLOB 'sqlite_*' AND name <> '_schema_migrations'
    ORDER BY type, name`).all();
}

if (!dumpPath) {
  console.error("Usage: node scripts/import-d1-sqlite.mjs [--dry-run] <wrangler-d1-data-export.sql>");
  process.exitCode = 2;
} else {
  const sqlDump = await readFile(resolve(dumpPath), "utf8");
  await access(databasePath);
  const expected = await expectedSchema();
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    const tables = expected.objects.filter(row => row.type === "table").map(row => row.name);

    function splitStatements(source) {
      const statements = [];
      let start = 0;
      let quote = null;
      let lineComment = false;
      let blockComment = false;
      for (let i = 0; i < source.length; i += 1) {
        const char = source[i];
        const next = source[i + 1];
        if (lineComment) {
          if (char === "\n") lineComment = false;
          continue;
        }
        if (blockComment) {
          if (char === "*" && next === "/") { blockComment = false; i += 1; }
          continue;
        }
        if (quote) {
          if (char === quote) {
            if (source[i + 1] === quote) { i += 1; continue; }
            quote = null;
          }
          continue;
        }
        if (char === "-" && next === "-") { lineComment = true; i += 1; continue; }
        if (char === "/" && next === "*") { blockComment = true; i += 1; continue; }
        if (char === "'" || char === '"' || char === "`") { quote = char; continue; }
        if (char === ";") {
          const statement = source.slice(start, i).trim();
          if (statement) statements.push(statement);
          start = i + 1;
        }
      }
      if (quote || blockComment) throw new Error("D1 export contains an unterminated SQL quote or comment");
      const tail = source.slice(start).trim();
      if (tail) statements.push(tail);
      return statements;
    }

    const knownTables = new Set(tables);
    const inserts = [];
    let skippedMigrationRows = 0;
    let skippedSqliteMetadataRows = 0;
    for (const statement of splitStatements(sqlDump)) {
      const normalized = statement.replace(/^(?:(?:--[^\n]*\n)|(?:\/\*[\s\S]*?\*\/)\s*)*/, "").trim();
      if (/^(?:PRAGMA\s+(?:foreign_keys|defer_foreign_keys)\s*=\s*(?:ON|OFF|TRUE|FALSE|0|1)|BEGIN(?:\s+TRANSACTION)?|COMMIT|END(?:\s+TRANSACTION)?)$/i.test(normalized)) continue;
      const match = /^INSERT\s+INTO\s+(?:"([^"]+)"|\`([^\`]+)\`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))(?![A-Za-z0-9_])/i.exec(normalized);
      if (!match) throw new Error("D1 data export contains a non-INSERT statement; refusing to execute untrusted SQL");
      const table = match.slice(1).find(Boolean);
      if (table === "d1_migrations") { skippedMigrationRows += 1; continue; }
      // SQLite owns sqlite_* metadata tables (for example sqlite_sequence). They are not application data.
      // AUTOINCREMENT counters are reconstructed naturally as imported row IDs are inserted.
      if (table.startsWith("sqlite_")) { skippedSqliteMetadataRows += 1; continue; }
      if (table === "_schema_migrations") throw new Error("D1 export must not overwrite the local SQLite migration ledger");
      if (!knownTables.has(table)) throw new Error(`D1 export references a table absent from the migrated SQLite schema: ${table}`);
      inserts.push(statement);
    }
    assert.ok(inserts.length > 0, "D1 data export contains no application rows");

    let summary;
    db.exec("BEGIN IMMEDIATE");
    try {
      // Validate the same target snapshot that receives the data.
      const ledger = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_schema_migrations'").get();
      assert.ok(ledger, "Target database must first be initialized with npm run db:migrate");
      const applied = db.prepare("SELECT filename FROM _schema_migrations ORDER BY filename").all().map(row => row.filename);
      assert.deepEqual(applied, expected.filenames, "Target migration ledger does not match this release");
      if (JSON.stringify(schemaObjects(db)) !== JSON.stringify(expected.objects)) {
        throw new Error("Target schema differs from the migrated reference database");
      }
      for (const table of tables) {
        const occupied = db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get();
        if (occupied) throw new Error(`Refusing to import into non-empty table: ${table}`);
      }
      db.exec("PRAGMA defer_foreign_keys = ON");
      for (const statement of inserts) {
        const insert = db.prepare(statement);
        if (insert.sourceSQL.trim() !== statement) throw new Error("Incomplete INSERT statement");
        insert.run();
      }
      const violations = db.prepare("PRAGMA foreign_key_check").all();
      assert.equal(violations.length, 0, `Imported data has foreign-key violations: ${JSON.stringify(violations.slice(0, 5))}`);
      summary = tables.map(table => ({
        table,
        rows: Number(db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count),
      })).filter(item => item.rows > 0);
      db.exec(dryRun ? "ROLLBACK" : "COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }

    console.log(JSON.stringify({
      dryRun,
      committed: !dryRun,
      importedStatements: inserts.length,
      skippedD1MigrationLedgerStatements: skippedMigrationRows,
      skippedSqliteMetadataStatements: skippedSqliteMetadataRows,
      importedTables: summary,
      foreignKeyViolations: 0,
    }, null, 2));
  } finally {
    db.close();
  }
}
