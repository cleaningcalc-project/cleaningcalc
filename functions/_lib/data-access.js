/**
 * Backend-neutral data access contract.
 *
 * The contract intentionally separates atomic batches from interactive
 * transactions: Cloudflare D1 supports batch(), but not a callback transaction
 * with arbitrary reads between writes. PostgreSQL transaction(callback) is
 * added only when a runtime can guarantee a pinned connection.
 */
export function createDataAccess(db) {
  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    throw new TypeError("A D1-compatible database adapter is required");
  }

  return Object.freeze({
    async fetchOne(sql, params = []) {
      if (!Array.isArray(params)) throw new TypeError("Query params must be an array");
      return db.prepare(sql).bind(...params).first();
    },

    async fetchMany(sql, params = []) {
      if (!Array.isArray(params)) throw new TypeError("Query params must be an array");
      const result = await db.prepare(sql).bind(...params).all();
      return result?.results ?? [];
    },

    async execute(sql, params = []) {
      if (!Array.isArray(params)) throw new TypeError("Query params must be an array");
      return db.prepare(sql).bind(...params).run();
    },

    async executeBatch(statements) {
      if (!Array.isArray(statements) || statements.some(
        item => !item || typeof item.sql !== "string" || !Array.isArray(item.params ?? [])
      )) {
        throw new TypeError("Batch must be an array of { sql, params } statements");
      }
      return db.batch(statements.map(item => db.prepare(item.sql).bind(...(item.params ?? []))));
    },

    async checkSchema(requiredColumns) {
      if (!requiredColumns || typeof requiredColumns !== "object" || Array.isArray(requiredColumns)) {
        throw new TypeError("Required schema must be a table-to-columns object");
      }
      for (const [table, columns] of Object.entries(requiredColumns)) {
        if (!/^[a-z_][a-z0-9_]*$/i.test(table) || !Array.isArray(columns) ||
            columns.some(column => typeof column !== "string" || !/^[a-z_][a-z0-9_]*$/i.test(column))) {
          throw new TypeError("Invalid required schema identifier");
        }
      }

      if (typeof db.inspectSchema === "function") {
        return Boolean(await db.inspectSchema(requiredColumns));
      }

      // Native Cloudflare D1 fallback. Identifiers are validated above and
      // originate from the application's static required-schema definition.
      const tableResult = await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
      const existingTables = new Set((tableResult.results || []).map(row => row.name));
      for (const [table, required] of Object.entries(requiredColumns)) {
        if (!existingTables.has(table)) return false;
        const info = await db.prepare("PRAGMA table_info(" + table + ")").all();
        const existingColumns = new Set((info.results || []).map(row => row.name));
        if (!required.every(column => existingColumns.has(column))) return false;
      }
      return true;
    }
  });
}
