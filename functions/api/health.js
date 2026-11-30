// Cloudflare Pages Function: GET /api/health
// Confirms that the Pages deployment can reach its configured D1 binding.
export async function onRequestGet({ env }) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };

  if (!env.DB) {
    return new Response(
      JSON.stringify({ ok: false, database: "not_configured" }),
      { status: 503, headers }
    );
  }

  try {
    const result = await env.DB.prepare("SELECT 1 AS ok").first();
    return new Response(
      JSON.stringify({
        ok: result?.ok === 1,
        database: result?.ok === 1 ? "connected" : "unavailable",
      }),
      { status: result?.ok === 1 ? 200 : 503, headers }
    );
  } catch {
    return new Response(
      JSON.stringify({ ok: false, database: "query_failed" }),
      { status: 503, headers }
    );
  }
}
