// Cloudflare Pages Function: GET /api/health
// Confirms the Pages deployment can reach D1 and that the complete SaaS schema is installed.
const REQUIRED_CALCULATION_COLUMNS = [
  "client_name_snapshot",
  "client_phone_snapshot",
  "client_city_snapshot",
];
const REQUIRED_PAYMENT_COLUMNS = ["idempotency_key"];
const REQUIRED_TRIGGERS = [
  "prevent_order_payment_update",
  "prevent_order_payment_delete",
  "prevent_order_payment_reversal_update",
  "prevent_order_payment_reversal_delete",
  "prevent_order_delete_with_payments",
  "prevent_calculation_contact_snapshot_update",
];
const REQUIRED_INDEXES = [
  "idx_auth_rate_limits_window_started",
  "idx_order_payments_company_idempotency",
];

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
    const [calculationColumns, paymentColumns, triggers, rateLimitIndexes, paymentIndexes] =
      await Promise.all([
        env.DB.prepare("PRAGMA table_info(calculations)").all(),
        env.DB.prepare("PRAGMA table_info(order_payments)").all(),
        env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all(),
        env.DB.prepare("PRAGMA index_list(auth_rate_limits)").all(),
        env.DB.prepare("PRAGMA index_list(order_payments)").all(),
      ]);

    const calculationColumnNames = new Set((calculationColumns.results || []).map((row) => row.name));
    const paymentColumnNames = new Set((paymentColumns.results || []).map((row) => row.name));
    const triggerNames = new Set((triggers.results || []).map((row) => row.name));
    const indexNames = new Set([
      ...(rateLimitIndexes.results || []).map((row) => row.name),
      ...(paymentIndexes.results || []).map((row) => row.name),
    ]);
    const missingSchema = {
      tables: REQUIRED_TABLES.filter((name) => !present.has(name)),
      calculationColumns: REQUIRED_CALCULATION_COLUMNS.filter((name) => !calculationColumnNames.has(name)),
      paymentColumns: REQUIRED_PAYMENT_COLUMNS.filter((name) => !paymentColumnNames.has(name)),
      triggers: REQUIRED_TRIGGERS.filter((name) => !triggerNames.has(name)),
      indexes: REQUIRED_INDEXES.filter((name) => !indexNames.has(name)),
    };
    const ready = Object.values(missingSchema).every((items) => items.length === 0);

    return new Response(
      JSON.stringify({
        ok: ready,
        database: ready ? "connected" : "schema_not_ready",
        ...(ready ? {} : { missingSchema }),
      }),
      { status: ready ? 200 : 503, headers }
    );
  } catch {
    return new Response(
      JSON.stringify({ ok: false, database: "query_failed" }),
      { status: 503, headers }
    );
  }
}
