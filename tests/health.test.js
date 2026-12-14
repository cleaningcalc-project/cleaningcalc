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

function envWithTables(tables) {
  return {
    DB: {
      prepare(sql) {
        return {
          async first() {
            if (sql === "SELECT 1 AS ok") return { ok: 1 };
            return null;
          },
          async all() {
            return { results: tables.map((name) => ({ name })) };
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
