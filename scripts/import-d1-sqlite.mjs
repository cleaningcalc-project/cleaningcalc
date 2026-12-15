import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const databasePath = process.env.SQLITE_PATH || "./data/cleaningcalc.sqlite";
const dumpPath = process.argv[2];

if (!dumpPath) {
  console.error("Usage: node scripts/import-d1-sqlite.mjs <wrangler-d1-data-export.sql>");
  process.exitCode = 2;
} else {
  const sqlDump = await readFile(resolve(dumpPath), "utf8");
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    const ledger = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_schema_migrations'").get();
    assert.ok(ledger, "Target database must first be initialized with npm run db:migrate");

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_schema_migrations'").all().map(row => row.name);
    assert.ok(tables.length > 0, "Target database schema is missing");
    for (const table of tables) {
      const count = db.prepare(`SELECT COUNT(*) AS count FROM "${table.replaceAll('"', '""')}"`).get().count;
      assert.equal(Number(count), 0, `Refusing to import into non-empty table: ${table}`);
    }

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
          } else if (char === "\\" && (quote === "'" || quote === '"')) {
            i += 1;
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

    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("PRAGMA defer_foreign_keys = ON");
      for (const statement of inserts) db.exec(statement);
      const violations = db.prepare("PRAGMA foreign_key_check").all();
      assert.equal(violations.length, 0, `Imported data has foreign-key violations: ${JSON.stringify(violations.slice(0, 5))}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    const summary = tables.map(table => ({
      table,
      rows: Number(db.prepare(`SELECT COUNT(*) AS count FROM "${table.replaceAll('"', '""')}"`).get().count),
    })).filter(item => item.rows > 0);
    console.log(JSON.stringify({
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
