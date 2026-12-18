import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestPatch as updateOrder } from "../functions/api/orders.js";

const USER = { id: "manager-1", email: "manager@example.test", full_name: "Manager" };
const COMPANY = "company-1";

function makeDb({ updateChanges = 0 } = {}) {
  const batches = [];
  return {
    batches,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        boundValues() { return values; },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM orders o") && sql.includes("actor_m")) {
            return {
              id: "order-1",
              status: "assigned",
              assignedTo: "executor-1",
              scheduledAt: null,
              activePaidAmount: 0,
            };
          }
          if (sql.includes("FROM company_memberships")) return { role: "manager" };

          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return null;
          return null;
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
      return statement;
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map((_, index) => ({
        success: true,
        meta: { changes: index === 0 ? updateChanges : 1 },
      }));
    },
  };
}

function request() {
  return new Request("https://preview.example.test/api/orders", {
    method: "PATCH",
    headers: {
      Cookie: "__Host-ck_session=session",
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      companyId: COMPANY,
      orderId: "order-1",
      status: "in_progress",
    }),
  });
}

test("stale order state update is rejected and does not append history", async () => {
  const db = makeDb({ updateChanges: 0 });
  const response = await updateOrder({ request: request(), env: { DB: db } });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_changed_concurrently" });
  assert.equal(db.batches.length, 1);
  assert.match(db.batches[0][0].sql, /AND status = \? AND assigned_to IS \?/);
  assert.equal(db.batches[0].length, 2);
  assert.match(db.batches[0][1].sql, /WHERE changes\(\) = 1/);
});

test("successful state update uses compare-and-set and records its history", async () => {
  const db = makeDb({ updateChanges: 1 });
  const response = await updateOrder({ request: request(), env: { DB: db } });

  assert.equal(response.status, 200);
  assert.equal(db.batches.length, 1);
  assert.deepEqual(db.batches[0][0].boundValues(), [
    "in_progress", "order-1", COMPANY, "assigned", "executor-1", "manager-1",
  ]);
  assert.match(db.batches[0][1].sql, /WHERE changes\(\) = 1/);
});

test("cancellation SQL rejects a payment recorded concurrently with the order update", async () => {
  const db = makeDb({ updateChanges: 0 });
  const req = new Request("https://preview.example.test/api/orders", {
    method: "PATCH",
    headers: {
      Cookie: "__Host-ck_session=session",
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      companyId: COMPANY,
      orderId: "order-1",
      status: "cancelled",
    }),
  });
  const response = await updateOrder({ request: req, env: { DB: db } });

  assert.equal(response.status, 409);
  assert.match(db.batches[0][0].sql, /NOT EXISTS \(SELECT 1 FROM order_payments/);
  assert.match(db.batches[0][0].sql, /order_payment_reversals/);
});
