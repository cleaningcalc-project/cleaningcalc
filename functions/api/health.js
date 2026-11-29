const REQUIRED_TABLES = [
  "companies",
  "users",
  "company_members",
  "invitations",
  "customers",
  "quotes",
  "orders",
  "sessions",
  "audit_logs",
  "auth_rate_limits"
];

export async function onRequestGet({ env }) {
  if (!env.DB) {
    return Response.json(
      { ok: false, database: "disconnected", error: "D1 binding DB is not configured" },
      { status: 503 }
    );
  }

  try {
    const result = await env.DB
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();

    const existing = new Set((result.results || []).map((row) => row.name));
    const schemaReady = REQUIRED_TABLES.every((table) => existing.has(table));

    if (!schemaReady) {
      return Response.json(
        { ok: false, database: "connected", schema: "pending" },
        { status: 503 }
      );
    }

    return Response.json({
      ok: true,
      database: "connected",
      schema: "ready"
    });
  } catch {
    return Response.json(
      { ok: false, database: "connected", error: "D1 health check failed" },
      { status: 500 }
    );
  }
}
