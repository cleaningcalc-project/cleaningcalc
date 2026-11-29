/**
 * Read-only D1 diagnostics for CleaningCalc.
 *
 * Required Pages bindings:
 *   - D1 database binding: DB
 *   - Secret environment variable: DIAGNOSTIC_TOKEN
 *
 * This endpoint exposes schema metadata only. It does not return application
 * rows and accepts only GET requests. SQL is fixed in source; no user-provided
 * SQL is executed.
 */
function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function onRequest({ request, env }) {
  if (request.method !== "GET") {
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }

  if (!env.DB || !env.DIAGNOSTIC_TOKEN) {
    return json({ ok: false, error: "diagnostics_not_configured" }, 503);
  }

  const authorization = request.headers.get("authorization") || "";
  const supplied = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";

  if (!constantTimeEqual(supplied, env.DIAGNOSTIC_TOKEN)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  try {
    const result = await env.DB.prepare(
      "SELECT type, name, tbl_name AS table_name, sql " +
      "FROM sqlite_master " +
      "WHERE type IN ('table', 'view', 'trigger', 'index') " +
      "AND name NOT LIKE 'sqlite_%' " +
      "ORDER BY type, name"
    ).all();

    const objects = (result.results || []).map((row) => ({
      type: row.type,
      name: row.name,
      table_name: row.table_name,
      // DDL can contain schema only; no user records are returned.
      sql: row.sql,
    }));

    return json({
      ok: true,
      database: "D1",
      object_count: objects.length,
      objects,
    });
  } catch {
    return json({ ok: false, error: "database_query_failed" }, 500);
  }
}
