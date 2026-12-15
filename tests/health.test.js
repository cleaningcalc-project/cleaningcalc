import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet } from "../functions/api/health.js";

const REQUIRED = [
  "companies", "users", "company_memberships", "sessions", "invitations",
  "company_settings", "customers", "calculations", "email_verification_tokens",
  "auth_rate_limits", "password_reset_tokens", "orders", "order_events",
  "order_payments", "order_payment_reversals", "public_quote_links", "subscription_plans",
  "company_subscriptions", "subscription_events",
];

const REQUIRED_COLUMNS = {
  company_memberships: ["role", "is_active"],
  order_payments: ["paid_at", "idempotency_key"],
  order_payment_reversals: ["payment_id", "reversed_at"],
  public_quote_links: ["token_hash", "expires_at", "revoked_at"],
  company_subscriptions: ["provider_event_at", "last_provider_event_id"],
};

function envWithTables(tables, omittedColumn = null) {
  return {
    DB: {
      prepare(sql) {
        return {
          async first() {
            if (sql === "SELECT 1 AS ok") return { ok: 1 };
            return null;
          },
          async all() {
            if (sql === "SELECT name FROM sqlite_master WHERE type = 'table'") {
              return { results: tables.map((name) => ({ name })) };
            }
            const table = sql.match(/^PRAGMA table_info\(([^)]+)\)$/)?.[1];
            if (table) {
              return { results: (REQUIRED_COLUMNS[table] || [])
                .filter((name) => !(omittedColumn?.table === table && omittedColumn.column === name))
                .map((name) => ({ name })) };
            }
            return { results: [] };
          },
        };
      },
    },
  };
}

test("health reports schema ready only when all SaaS, order and finance tables exist", async () => {
  const response = await onRequestGet({ env: envWithTables(REQUIRED) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, database: "connected" });
});

test("health rejects a database missing an order or finance table", async () => {
  for (const missing of ["orders", "order_events", "order_payments", "order_payment_reversals", "public_quote_links", "subscription_plans", "company_subscriptions", "subscription_events"]) {
    const response = await onRequestGet({
      env: envWithTables(REQUIRED.filter((name) => name !== missing)),
    });
    assert.equal(response.status, 503, `missing ${missing} must fail health check`);
    assert.deepEqual(await response.json(), { ok: false, database: "schema_not_ready" });
  }
});

test("health reports an unconfigured database", async () => {
  const response = await onRequestGet({ env: {} });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, database: "not_configured" });
});


test("health rejects an outdated schema missing a required column", async () => {
  for (const omittedColumn of [
    { table: "company_memberships", column: "is_active" },
    { table: "order_payments", column: "idempotency_key" },
    { table: "order_payment_reversals", column: "reversed_at" },
    { table: "public_quote_links", column: "token_hash" },
    { table: "company_subscriptions", column: "last_provider_event_id" },
  ]) {
    const response = await onRequestGet({ env: envWithTables(REQUIRED, omittedColumn) });
    assert.equal(response.status, 503, `missing ${omittedColumn.table}.${omittedColumn.column} must fail health check`);
    assert.deepEqual(await response.json(), { ok: false, database: "schema_not_ready" });
  }
});
