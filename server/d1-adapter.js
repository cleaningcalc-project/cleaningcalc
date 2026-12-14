import { DatabaseSync } from "node:sqlite";

/**
 * Small compatibility layer for the Cloudflare D1 API used by this project.
 *
 * It intentionally implements only the methods exercised by the current
 * Pages Functions: prepare/bind/first/all/run, batch and exec.
 * Keep this adapter behind the Node runtime; Cloudflare continues using D1.
 */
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
    return columnName === undefined ? row : (row[columnName] ?? null);
  }

  all() {
    const statement = this.database._prepare(this.sql);
    const results = statement.all(...this.values);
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

  raw(options = {}) {
    const statement = this.database._prepare(this.sql);
    const columnNames = options?.columnNames === true
      ? statement.columns().map((column) => column.name)
      : null;
    const rows = statement.raw(true).all(...this.values);
    return columnNames ? [columnNames, ...rows] : rows;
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
          const rows = prepared.all(...statement.values);
          return {
            success: true,
            results: rows,
            meta: { ...resultMeta(), rows_read: rows.length },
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
