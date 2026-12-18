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

const REQUIRED_COLUMN_QUERIES = [
  "SELECT address, notes FROM customers LIMIT 0",
  "SELECT role, is_active FROM company_memberships LIMIT 0",
  "SELECT paid_at, idempotency_key FROM order_payments LIMIT 0",
  "SELECT payment_id, reversed_at, idempotency_key FROM order_payment_reversals LIMIT 0",
  "SELECT token_hash, expires_at, revoked_at FROM public_quote_links LIMIT 0",
  "SELECT provider_event_at, last_provider_event_id FROM company_subscriptions LIMIT 0",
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
    let schemaReady = REQUIRED_TABLES.every((name) => present.has(name));
    if (schemaReady) {
      for (const query of REQUIRED_COLUMN_QUERIES) {
        try {
          // A zero-row SELECT verifies required columns without depending on PRAGMA support.
          await env.DB.prepare(query).all();
        } catch {
          schemaReady = false;
          break;
        }
      }
    }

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
