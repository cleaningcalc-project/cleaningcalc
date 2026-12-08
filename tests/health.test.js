import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet } from "../functions/api/health.js";

const REQUIRED = [
  "companies", "users", "company_memberships", "sessions", "invitations",
  "company_settings", "customers", "calculations", "email_verification_tokens",
  "auth_rate_limits", "password_reset_tokens", "orders", "order_events",
  "order_payments", "order_payment_reversals",
];
const REQUIRED_CALCULATION_COLUMNS = [
  "client_name_snapshot", "client_phone_snapshot", "client_city_snapshot",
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

function envWithSchema({
  tables = REQUIRED,
  calculationColumns = REQUIRED_CALCULATION_COLUMNS,
  paymentColumns = REQUIRED_PAYMENT_COLUMNS,
  triggers = REQUIRED_TRIGGERS,
  rateLimitIndexes = [REQUIRED_INDEXES[0]],
  paymentIndexes = [REQUIRED_INDEXES[1]],
} = {}) {
  return {
    DB: {
      prepare(sql) {
        return {
          async first() {
            if (sql === "SELECT 1 AS ok") return { ok: 1 };
            return null;
          },
          async all() {
            if (sql.includes("sqlite_master") && sql.includes("type = 'table'")) {
              return { results: tables.map((name) => ({ name })) };
            }
            if (sql === "PRAGMA table_info(calculations)") {
              return { results: calculationColumns.map((name) => ({ name })) };
            }
            if (sql === "PRAGMA table_info(order_payments)") {
              return { results: paymentColumns.map((name) => ({ name })) };
            }
            if (sql.includes("sqlite_master") && sql.includes("type = 'trigger'")) {
              return { results: triggers.map((name) => ({ name })) };
            }
            if (sql === "PRAGMA index_list(auth_rate_limits)") {
              return { results: rateLimitIndexes.map((name) => ({ name })) };
            }
            if (sql === "PRAGMA index_list(order_payments)") {
              return { results: paymentIndexes.map((name) => ({ name })) };
            }
            return { results: [] };
          },
        };
      },
    },
  };
}

test("health reports ready only when all SaaS, order, finance and integrity schema exists", async () => {
  const response = await onRequestGet({ env: envWithSchema() });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, database: "connected" });
});

test("health rejects a database missing an order or finance table", async () => {
  for (const missing of ["orders", "order_events", "order_payments", "order_payment_reversals"]) {
    const response = await onRequestGet({
      env: envWithSchema({ tables: REQUIRED.filter((name) => name !== missing) }),
    });
    assert.equal(response.status, 503, `missing ${missing} must fail health check`);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.database, "schema_not_ready");
    assert.ok(body.missingSchema.tables.includes(missing));
  }
});

test("health reports an unconfigured database", async () => {
  const response = await onRequestGet({ env: {} });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, database: "not_configured" });
});

test("health rejects a database missing any immutable calculation snapshot column", async () => {
  for (const missing of REQUIRED_CALCULATION_COLUMNS) {
    const response = await onRequestGet({
      env: envWithSchema({ calculationColumns: REQUIRED_CALCULATION_COLUMNS.filter((name) => name !== missing) }),
    });
    assert.equal(response.status, 503, `missing ${missing} must fail health check`);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.database, "schema_not_ready");
    assert.ok(body.missingSchema.calculationColumns.includes(missing));
  }
});

test("health rejects a database missing the payment idempotency column", async () => {
  const response = await onRequestGet({ env: envWithSchema({ paymentColumns: [] }) });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.ok(body.missingSchema.paymentColumns.includes("idempotency_key"));
});

test("health rejects a database missing any immutable ledger trigger", async () => {
  for (const missing of REQUIRED_TRIGGERS) {
    const response = await onRequestGet({
      env: envWithSchema({ triggers: REQUIRED_TRIGGERS.filter((name) => name !== missing) }),
    });
    assert.equal(response.status, 503, `missing ${missing} must fail health check`);
    const body = await response.json();
    assert.ok(body.missingSchema.triggers.includes(missing));
  }
});

test("health rejects a database missing either required operational index", async () => {
  const cases = [
    { rateLimitIndexes: [] },
    { paymentIndexes: [] },
  ];
  for (const options of cases) {
    const response = await onRequestGet({ env: envWithSchema(options) });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.database, "schema_not_ready");
    assert.ok(body.missingSchema.indexes.length > 0);
  }
});
