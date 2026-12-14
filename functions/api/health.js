// Cloudflare Pages Function: GET /api/health
// Confirms the Pages deployment can reach D1 and that the SaaS schema is installed.
const REQUIRED_TABLES = [
  "companies",
  "users",
  "company_memberships",
  "sessions",
  "invitations",
  "company_settings",
  "customers",
  "calculations",
  "email_verification_tokens",
  "auth_rate_limits",
  "password_reset_tokens",
  "orders",
  "order_events",
  "order_payments",
  "order_payment_reversals",
  "public_quote_links",
  "subscription_plans",
  "company_subscriptions",
  "subscription_events",
];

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
    if (result?.ok !== 1) {
      return new Response(
        JSON.stringify({ ok: false, database: "unavailable" }),
        { status: 503, headers }
      );
    }

    const schema = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'"
    ).all();
    const present = new Set((schema.results || []).map((row) => row.name));
    const schemaReady = REQUIRED_TABLES.every((name) => present.has(name));

    return new Response(
      JSON.stringify({
        ok: schemaReady,
        database: schemaReady ? "connected" : "schema_not_ready",
      }),
      { status: schemaReady ? 200 : 503, headers }
    );
  } catch {
    return new Response(
      JSON.stringify({ ok: false, database: "query_failed" }),
      { status: 503, headers }
    );
  }
}
