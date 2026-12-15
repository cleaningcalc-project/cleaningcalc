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

const REQUIRED_COLUMN_QUERIES = [
  ["company_memberships", ["role", "is_active"], "SELECT role, is_active FROM company_memberships LIMIT 0"],
  ["customers", ["address", "notes"], "SELECT address, notes FROM customers LIMIT 0"],
  ["order_payments", ["paid_at", "idempotency_key"], "SELECT paid_at, idempotency_key FROM order_payments LIMIT 0"],
  ["order_payment_reversals", ["payment_id", "reversed_at", "idempotency_key"], "SELECT payment_id, reversed_at, idempotency_key FROM order_payment_reversals LIMIT 0"],
  ["public_quote_links", ["token_hash", "expires_at", "revoked_at"], "SELECT token_hash, expires_at, revoked_at FROM public_quote_links LIMIT 0"],
  ["company_subscriptions", ["provider_event_at", "last_provider_event_id"], "SELECT provider_event_at, last_provider_event_id FROM company_subscriptions LIMIT 0"],
];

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
            const required = REQUIRED_COLUMN_QUERIES.find(([, , query]) => query === sql);
            if (required) {
              const [table, columns] = required;
              if (omittedColumn?.table === table && columns.includes(omittedColumn.column)) {
                throw new Error("no such column");
              }
              return { results: [] };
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
    { table: "customers", column: "notes" },
    { table: "customers", column: "address" },
    { table: "order_payments", column: "idempotency_key" },
    { table: "order_payment_reversals", column: "reversed_at" },
    { table: "order_payment_reversals", column: "idempotency_key" },
    { table: "public_quote_links", column: "token_hash" },
    { table: "company_subscriptions", column: "last_provider_event_id" },
  ]) {
    const response = await onRequestGet({ env: envWithTables(REQUIRED, omittedColumn) });
    assert.equal(response.status, 503, `missing ${omittedColumn.table}.${omittedColumn.column} must fail health check`);
    assert.deepEqual(await response.json(), { ok: false, database: "schema_not_ready" });
  }
});
