import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet } from "../functions/api/health.js";

const REQUIRED = [
  "companies", "users", "company_memberships", "sessions", "invitations",
  "company_settings", "customers", "calculations", "email_verification_tokens",
  "auth_rate_limits", "password_reset_tokens", "orders", "order_events",
  "order_payments", "order_payment_reversals",
];
const REQUIRED_COLUMNS = [
  "client_name_snapshot", "client_phone_snapshot", "client_city_snapshot",
];
const REQUIRED_TRIGGERS = ["prevent_calculation_contact_snapshot_update"];

function envWithSchema({ tables = REQUIRED, columns = REQUIRED_COLUMNS, triggers = REQUIRED_TRIGGERS } = {}) {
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
              return { results: columns.map((name) => ({ name })) };
            }
            if (sql.includes("sqlite_master") && sql.includes("type = 'trigger'")) {
              return { results: triggers.map((name) => ({ name })) };
            }
            return { results: [] };
          },
        };
      },
    },
  };
}

test("health reports schema ready only when all SaaS, order and finance tables exist", async () => {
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


test("health rejects a database without all immutable calculation snapshot columns", async () => {
  for (const missing of REQUIRED_COLUMNS) {
    const response = await onRequestGet({
      env: envWithSchema({ columns: REQUIRED_COLUMNS.filter((name) => name !== missing) }),
    });
    assert.equal(response.status, 503, `missing ${missing} must fail health check`);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.database, "schema_not_ready");
    assert.ok(body.missingSchema.calculationColumns.includes(missing));
  }
});

test("health rejects a database without the snapshot immutability trigger", async () => {
  const response = await onRequestGet({ env: envWithSchema({ triggers: [] }) });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.database, "schema_not_ready");
  assert.ok(body.missingSchema.triggers.includes("prevent_calculation_contact_snapshot_update"));
});
