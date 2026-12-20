import { DatabaseSync } from "node:sqlite";

/**
 * Small compatibility layer for the Cloudflare D1 API used by this project.
 *
 * It intentionally implements only the methods exercised by the current
 * Pages Functions: prepare/bind/first/all/run, batch and exec.
 * Keep this adapter behind the Node runtime; Cloudflare continues using D1.
 */
function plainRow(row) {
  return row == null ? null : Object.fromEntries(Object.entries(row));
}

function resultMeta(statementResult = {}) {
  return {
    changes: Number(statementResult.changes ?? 0),
    last_row_id: statementResult.lastInsertRowid == null
      ? null
      : Number(statementResult.lastInsertRowid),
    duration: 0,
    changed_db: Number(statementResult.changes ?? 0) > 0,
    size_after: 0,
    rows_read: 0,
    rows_written: Number(statementResult.changes ?? 0),
  };
}

class PreparedStatement {
  constructor(database, sql, values = []) {
    this.database = database;
    this.sql = sql;
    this.values = values;
  }

  bind(...values) {
    return new PreparedStatement(this.database, this.sql, values);
  }

  first(columnName) {
    const row = this.database._prepare(this.sql).get(...this.values);
    if (row === undefined) return null;
    const plain = plainRow(row);
    return columnName === undefined ? plain : (plain[columnName] ?? null);
  }

  all() {
    const statement = this.database._prepare(this.sql);
    const results = statement.all(...this.values).map(plainRow);
    return {
      success: true,
      results,
      meta: { ...resultMeta(), rows_read: results.length },
    };
  }

  run() {
    const result = this.database._prepare(this.sql).run(...this.values);
    return { success: true, meta: resultMeta(result) };
  }

}

export class SqliteD1Database {
  constructor(databaseSync) {
    if (!databaseSync || typeof databaseSync.prepare !== "function") {
      throw new TypeError("SqliteD1Database requires a node:sqlite DatabaseSync instance");
    }
    this.connection = databaseSync;
    this.connection.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  }

  _prepare(sql) {
    if (typeof sql !== "string" || !sql.trim()) {
      throw new TypeError("SQL must be a non-empty string");
    }
    return this.connection.prepare(sql);
  }

  prepare(sql) {
    return new PreparedStatement(this, sql);
  }

  exec(sql) {
    this.connection.exec(sql);
    return this;
  }

  batch(statements) {
    if (!Array.isArray(statements) || statements.some(
      (statement) => !(statement instanceof PreparedStatement) || statement.database !== this
    )) {
      throw new TypeError("batch() expects prepared statements from this database");
    }

    this.connection.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((statement) => {
        const prepared = this._prepare(statement.sql);
        const columns = prepared.columns();
        if (columns.length > 0) {
          const rows = prepared.all(...statement.values).map(plainRow);
          let leadingSql = statement.sql.trimStart();
          while (leadingSql.startsWith("--") || leadingSql.startsWith("/*")) {
            if (leadingSql.startsWith("--")) {
              const newline = leadingSql.indexOf("\n");
              leadingSql = newline === -1 ? "" : leadingSql.slice(newline + 1).trimStart();
            } else {
              const commentEnd = leadingSql.indexOf("*/", 2);
              leadingSql = commentEnd === -1 ? "" : leadingSql.slice(commentEnd + 2).trimStart();
            }
          }
          const upperSql = leadingSql.toUpperCase();
          const isDml = ["INSERT", "UPDATE", "DELETE", "REPLACE"].some((keyword) =>
            upperSql.startsWith(keyword + " ") ||
            upperSql.startsWith(keyword + "\n") ||
            upperSql.startsWith(keyword + "\t")
          );
          const isReturningWrite = isDml && upperSql.includes("RETURNING");
          const writeMeta = isReturningWrite
            ? this.connection.prepare("SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid").get()
            : {};
          return {
            success: true,
            results: rows,
            meta: { ...resultMeta(writeMeta), rows_read: rows.length },
          };
        }
        const result = prepared.run(...statement.values);
        return { success: true, meta: resultMeta(result) };
      });
      this.connection.exec("COMMIT");
      return results;
    } catch (error) {
      this.connection.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.connection.close();
  }
}

export function openSqliteD1Database(path = ":memory:") {
  const database = new DatabaseSync(path);
  if (path !== ":memory:") database.exec("PRAGMA journal_mode = WAL;");
  return new SqliteD1Database(database);
}
