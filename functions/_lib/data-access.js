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
    }
  });
}
