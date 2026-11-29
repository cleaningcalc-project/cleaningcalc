export async function onRequestGet({ env }) {
  if (!env.DB) {
    return Response.json(
      { ok: false, error: "D1 binding DB is not configured" },
      { status: 503 }
    );
  }

  try {
    const result = await env.DB
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all();

    return Response.json({
      ok: true,
      database: "connected",
      tables: (result.results || []).map((row) => row.name)
    });
  } catch (error) {
    return Response.json(
      { ok: false, error: "D1 query failed" },
      { status: 500 }
    );
  }
}
