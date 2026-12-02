/**
 * Small compatibility adapter exposing the subset of the Cloudflare D1 API
 * used by the current Pages Functions, backed by an injected node-postgres Pool.
 *
 * This module deliberately does not import "pg": the host application owns
 * dependency installation and Pool lifecycle. It is not wired into production.
 */
function translatePlaceholders(sql) {
  let out = "", index = 0, state = "normal";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i], next = sql[i + 1];
    if (state === "single") {
      out += ch;
      if (ch === "'" && next === "'") { out += next; i++; }
      else if (ch === "'") state = "normal";
      continue;
    }
    if (state === "double") {
      out += ch;
      if (ch === '"' && next === '"') { out += next; i++; }
      else if (ch === '"') state = "normal";
      continue;
    }
    if (state === "line-comment") {
      out += ch;
      if (ch === "\n") state = "normal";
      continue;
    }
    if (state === "block-comment") {
      out += ch;
      if (ch === "*" && next === "/") { out += next; i++; state = "normal"; }
      continue;
    }
    if (ch === "'") { state = "single"; out += ch; continue; }
    if (ch === '"') { state = "double"; out += ch; continue; }
    if (ch === "-" && next === "-") { state = "line-comment"; out += "--"; i++; continue; }
    if (ch === "/" && next === "*") { state = "block-comment"; out += "/*"; i++; continue; }
    if (ch === "?") { out += "$" + (++index); continue; }
    out += ch;
  }
  return out;
}

export function translateSqliteSql(sql) {
  if (typeof sql !== "string" || !sql.trim()) throw new TypeError("SQL must be a non-empty string");
  let translated = sql;
  translated = translated.replace(
    /strftime\('%Y-%m-%dT%H:%M:%fZ',\s*'now',\s*'\+(\d+) days'\)/gi,
    "CURRENT_TIMESTAMP + INTERVAL '$1 days'"
  );
  translated = translated.replace(
    /strftime\('%Y-%m-%dT%H:%M:%fZ',\s*'now'\)/gi,
    "CURRENT_TIMESTAMP"
  );
  translated = translated.replace(/unixepoch\(\)/gi, "FLOOR(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP))::bigint");
  // Emails are normalized to lowercase on write. Removing this SQLite-only
  // collation is safe for those normalized columns; ORDER BY becomes portable.
  translated = translated.replace(/\s+COLLATE\s+NOCASE/gi, "");
  if (/\b(?:strftime|unixepoch)\s*\(/i.test(translated)) {
    throw new Error("Unsupported SQLite date function in PostgreSQL adapter SQL");
  }
  return translatePlaceholders(translated);
}

function normalizePostgresError(error) {
  // Preserve the existing registration handler's duplicate-email contract.
  if (error?.code === "23505" && /users_email/i.test(String(error.constraint || ""))) {
    const mapped = new Error("UNIQUE constraint failed: users.email");
    mapped.code = error.code;
    mapped.cause = error;
    return mapped;
  }
  return error;
}

async function query(pool, sql, values) {
  try {
    return await pool.query(sql, values);
  } catch (error) {
    throw normalizePostgresError(error);
  }
}

class PostgresPreparedStatement {
  constructor(pool, sql, values = []) {
    this.pool = pool;
    this.sql = sql;
    this.values = values;
  }

  bind(...values) {
    return new PostgresPreparedStatement(this.pool, this.sql, values);
  }

  async first(column) {
    const result = await query(this.pool, translateSqliteSql(this.sql), this.values);
    const row = result.rows[0] || null;
    return column && row ? row[column] ?? null : row;
  }

  async all() {
    const result = await query(this.pool, translateSqliteSql(this.sql), this.values);
    return { results: result.rows || [], success: true, meta: { changes: result.rowCount || 0 } };
  }

  async run() {
    const result = await query(this.pool, translateSqliteSql(this.sql), this.values);
    return { success: true, meta: { changes: result.rowCount || 0 } };
  }
}

/**
 * Return a D1-shaped adapter. batch() executes every prepared statement in one
 * PostgreSQL transaction, matching the atomic behavior expected by this app.
 */
export function createPostgresD1Adapter(pool) {
  if (!pool || typeof pool.query !== "function" || typeof pool.connect !== "function") {
    throw new TypeError("A node-postgres Pool-compatible object is required");
  }
  return {
    async inspectSchema(requiredColumns) {
      const tables = Object.keys(requiredColumns);
      const tableResult = await pool.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ANY($1::text[])",
        [tables]
      );
      const existingTables = new Set(tableResult.rows.map(row => row.table_name));
      if (!tables.every(table => existingTables.has(table))) return false;

      const columnResult = await pool.query(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ANY($1::text[])",
        [tables]
      );
      const columnsByTable = new Map();
      for (const row of columnResult.rows) {
        if (!columnsByTable.has(row.table_name)) columnsByTable.set(row.table_name, new Set());
        columnsByTable.get(row.table_name).add(row.column_name);
      }
      return Object.entries(requiredColumns).every(([table, required]) =>
        required.every(column => columnsByTable.get(table)?.has(column))
      );
    },
    prepare(sql) {
      return new PostgresPreparedStatement(pool, sql);
    },
    async batch(statements) {
      if (!Array.isArray(statements) || statements.some(item => !(item instanceof PostgresPreparedStatement) || item.pool !== pool)) {
        throw new TypeError("batch() expects statements prepared by this adapter");
      }
      const client = await pool.connect();
      const results = [];
      try {
        await client.query("BEGIN");
        for (const statement of statements) {
          const result = await client.query(translateSqliteSql(statement.sql), statement.values).catch(error => { throw normalizePostgresError(error); });
          results.push({ success: true, meta: { changes: result.rowCount || 0 } });
        }
        await client.query("COMMIT");
        return results;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch {}
        throw error;
      } finally {
        client.release();
      }
    }
  };
}
