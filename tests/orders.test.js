import assert from "node:assert/strict";
import { test } from "node:test";
import {
  onRequestGet as listOrders,
  onRequestPost as createOrder,
  onRequestPatch as updateOrder,
} from "../functions/api/orders.js";

const USER = { id: "user-1", email: "user@example.test", full_name: "Test User" };
const COMPANY = "company-1";

function makeDb({ role = "manager", order = { id: "order-1", status: "assigned", assignedTo: USER.id }, customer = null, calculation = null, batchResults = null, subscription = null, orderCount = 0, priorOrder = null } = {}) {
  const calls = [];
  const firstCalls = [];
  const batches = [];
  return {
    calls, firstCalls, batches,
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) { values = args; return stmt; },
        boundValues() { return values; },
        async first() {
          firstCalls.push({ sql, values });
          if (sql.includes("FROM company_subscriptions s")) return subscription;
          if (sql.includes("COUNT(*) AS orderCount")) return { orderCount };
          if (sql.includes("FROM orders WHERE company_id = ? AND idempotency_key = ?")) return priorOrder;
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM orders o") && sql.includes("actor_m")) return order && values[0] === order.id && values[1] === COMPANY ? { activePaidAmount: 0, ...order } : null;
          if (sql.includes("FROM company_memberships") && sql.includes("user_id = ?")) {
            if (sql.includes("SELECT role")) return values[0] === COMPANY ? (values[1] === USER.id ? { role } : { role: "executor" }) : null;
            return { role: "executor" };
          }
          if (sql.includes("FROM customers WHERE")) return customer;
          if (sql.includes("FROM calculations WHERE")) return calculation;
          return null;
        },
        async all() { calls.push({ sql, values }); return { results: [{ id: "order-1" }] }; },
        async run() { calls.push({ sql, values }); return { success: true, meta: { changes: 1 } }; },
      };
      return stmt;
    },
    async batch(statements) { batches.push(statements); return batchResults || statements.map(() => ({ meta: { changes: 1 } })); },
  };
}

function request(path, method = "GET", body) {
  const headers = { Cookie: "__Host-ck_session=session", Origin: "https://preview.example.test" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request("https://preview.example.test" + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test("owner, administrator and manager can list all company orders", async () => {
  for (const role of ["owner", "administrator", "manager"]) {
    const db = makeDb({ role });
    const response = await listOrders({
      request: request("/api/orders?companyId=company-1"),
      env: { DB: db },
    });
    assert.equal(response.status, 200, role);
    assert.deepEqual(await response.json(), { orders: [{ id: "order-1" }] });
    assert.match(db.calls[0].sql, /WHERE o\.company_id = \?/);
    assert.deepEqual(db.calls[0].values, [0, 0, 0, 0, COMPANY, COMPANY, USER.id, role, "", "", 0, USER.id, 50]);
  }
});

test("executor order list is restricted to their own assignment", async () => {
  const db = makeDb({ role: "executor" });
  const response = await listOrders({ request: request("/api/orders?companyId=company-1"), env: { DB: db } });
  assert.equal(response.status, 200);
  assert.match(db.calls[0].sql, /o\.assigned_to = \?/);
  assert.match(db.calls[0].sql, /WHERE p\.company_id = \? AND r\.id IS NULL GROUP BY/);
  assert.deepEqual(db.calls[0].values, [1, 1, 1, 1, COMPANY, COMPANY, USER.id, "executor", "", "", 1, USER.id, 50]);
});

test("executor cannot update an order assigned to another employee", async () => {
  const db = makeDb({ role: "executor", order: { id: "order-1", status: "assigned", assignedTo: "someone-else" } });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", status: "in_progress" }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.batches.length, 0);
});

test("executor can start only their assigned order and event is written atomically", async () => {
  const db = makeDb({ role: "executor" });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", status: "in_progress" }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal(db.batches.length, 1);
  assert.equal(db.batches[0].length, 2);
});

test("executor cannot change order details or assign work", async () => {
  const db = makeDb({ role: "executor" });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", address: "New address" }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.batches.length, 0);
});

test("manager cannot reassign a completed order", async () => {
  const db = makeDb({ role: "manager", order: { id: "order-1", status: "completed", assignedTo: USER.id } });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", assignedTo: "executor-2" }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_closed" });
  assert.equal(db.batches.length, 0);
});

test("order writes require same-origin requests", async () => {
  const db = makeDb();
  const req = new Request("https://preview.example.test/api/orders", {
    method: "POST",
    headers: { Cookie: "__Host-ck_session=session", "Content-Type": "application/json" },
    body: JSON.stringify({ companyId: COMPANY }),
  });
  const response = await createOrder({ request: req, env: { DB: db } });
  assert.equal(response.status, 403);
  assert.equal(db.batches.length, 0);
});


test("manager cannot set assigned status without selecting an executor", async () => {
  const db = makeDb({ role: "manager", order: { id: "order-1", status: "new", assignedTo: null } });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", status: "assigned" }),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  assert.equal(db.batches.length, 0);
});

test("manager assigns an active executor and status becomes assigned atomically", async () => {
  const db = makeDb({ role: "manager", order: { id: "order-1", status: "new", assignedTo: null } });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", assignedTo: "executor-2" }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal(db.batches.length, 1);
  assert.equal(db.batches[0].length, 3);
});

test("assignment SQL rechecks executor membership atomically to prevent a deactivation race", async () => {
  const db = makeDb({
    role: "manager",
    order: { id: "order-1", status: "new", assignedTo: null },
    batchResults: [{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { meta: { changes: 0 } }],
  });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", assignedTo: "executor-2" }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_changed_concurrently" });
  assert.match(db.batches[0][0].sql, /EXISTS \(SELECT 1 FROM company_memberships/);
  assert.match(db.batches[0][0].sql, /m\.is_active = 1 AND m\.role = 'executor'/);
  assert.deepEqual(db.batches[0][0].boundValues(), [
    "executor-2", "assigned", "order-1", COMPANY, "new", null, "executor-2", "executor-2", USER.id,
  ]);
});


test("calendar order query is bounded to the requested half-open schedule range", async () => {
  const db = makeDb({ role: "manager" });
  const response = await listOrders({
    request: request("/api/orders?companyId=company-1&scheduledFrom=1790000000&scheduledTo=1790604800&limit=100"),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.match(db.calls[0].sql, /o\.scheduled_at >= \? AND o\.scheduled_at < \?/);
  assert.deepEqual(db.calls[0].values, [0, 0, 0, 0, COMPANY, COMPANY, USER.id, "manager", "", "", 0, USER.id, 1790000000, 1790604800, 100]);
});

test("calendar order query rejects incomplete or reversed schedule ranges", async () => {
  const db = makeDb({ role: "manager" });
  const response = await listOrders({
    request: request("/api/orders?companyId=company-1&scheduledFrom=1790604800"),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_schedule_range" });
  assert.equal(db.calls.length, 0);
});

test("creating an order requires a saved calculation and cannot accept a browser price", async () => {
  const db = makeDb({ role: "manager" });
  const response = await createOrder({
    request: request("/api/orders", "POST", { companyId: COMPANY, idempotencyKey: "order-request-123456", priceAmount: 1, address: "СПб" }),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "calculation_required" });
  assert.equal(db.batches.length, 0);
});

test("creating an order from a calculation inherits its customer and server total", async () => {
  const db = makeDb({
    role: "manager",
    calculation: { id: "calc-1", customer_id: "customer-1", total_amount: 12500 },
    batchResults: [
      { meta: { changes: 1 } }, { meta: { changes: 1 } },
      { results: [{ id: "order-1", status: "new", customerId: "customer-1", calculationId: "calc-1",
        createdBy: USER.id, scheduledAt: null, address: "СПб", notes: null, priceAmount: 12500 }] },
    ],
  });
  const response = await createOrder({
    request: request("/api/orders", "POST", {
      companyId: COMPANY,
      calculationId: "calc-1",
      idempotencyKey: "order-request-123456",
      priceAmount: 1,
      address: "СПб",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  assert.equal(db.batches.length, 1);
  assert.equal(db.batches[0].length, 3);
  assert.match(db.batches[0][0].sql, /INSERT INTO orders/);
  assert.match(db.batches[0][0].sql, /ON CONFLICT/);
  assert.match(db.batches[0][0].sql, /p\.max_orders_per_period IS NULL/);
  assert.match(db.batches[0][0].sql, /existing\.created_at >= COALESCE/);
  assert.match(db.batches[0][0].sql, /s\.status = 'trialing'/);
  assert.deepEqual(db.batches[0][0].boundValues().slice(1, 5), [
    COMPANY, "customer-1", "calc-1", USER.id,
  ]);
  assert.equal(db.batches[0][0].boundValues()[8], 12500);
  assert.equal(db.batches[0][0].boundValues()[9], "order-request-123456");
  assert.deepEqual(db.batches[0][0].boundValues().slice(10), [
    null, COMPANY, COMPANY, COMPANY, USER.id, COMPANY, "calc-1", "customer-1", "customer-1", COMPANY, "customer-1",
  ]);
  assert.match(db.batches[0][0].sql, /actor_m\.is_active = 1/);
  assert.match(db.batches[0][0].sql, /actor_m\.role IN \('owner', 'administrator', 'manager'\)/);
  assert.match(db.batches[0][0].sql, /c\.customer_id IS \?/);
  assert.match(db.batches[0][0].sql, /customer_row\.company_id = \?/);
  assert.match(db.batches[0][0].sql, /WHERE \([\s\S]*NOT EXISTS[\s\S]*OR EXISTS[\s\S]*\)[\s\S]*AND EXISTS/);
});

test("retrying an order with the same idempotency key returns the original order", async () => {
  const db = makeDb({
    role: "manager",
    calculation: { id: "calc-1", customer_id: "customer-1", total_amount: 12500 },
    batchResults: [
      { meta: { changes: 0 } }, { meta: { changes: 0 } },
      { results: [{ id: "order-original", status: "assigned", customerId: "customer-1", calculationId: "calc-1",
        createdBy: USER.id, scheduledAt: null, address: "СПб", notes: null, priceAmount: 12500 }] },
    ],
  });
  const response = await createOrder({ request: request("/api/orders", "POST", {
    companyId: COMPANY, calculationId: "calc-1", idempotencyKey: "order-request-123456", address: "СПб",
  }), env: { DB: db } });
  assert.equal(response.status, 200);
  assert.match(db.batches[0][2].sql, /actor_m\.is_active = 1/);
  assert.deepEqual(db.batches[0][2].boundValues(), [COMPANY, "order-request-123456", USER.id]);
  const body = await response.json();
  assert.deepEqual(body.order, { id: "order-original", status: "assigned" });
  assert.equal(body.replayed, true);
});

test("reusing an order idempotency key with changed details is rejected", async () => {
  const db = makeDb({
    role: "manager",
    calculation: { id: "calc-1", customer_id: "customer-1", total_amount: 12500 },
    batchResults: [
      { meta: { changes: 0 } }, { meta: { changes: 0 } },
      { results: [{ id: "order-original", customerId: "customer-1", calculationId: "calc-1",
        createdBy: USER.id, scheduledAt: null, address: "Other address", notes: null, priceAmount: 12500 }] },
    ],
  });
  const response = await createOrder({ request: request("/api/orders", "POST", {
    companyId: COMPANY, calculationId: "calc-1", idempotencyKey: "order-request-123456", address: "СПб",
  }), env: { DB: db } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "idempotency_key_conflict" });
});

test("order writes require a valid idempotency key", async () => {
  const db = makeDb({ role: "manager", calculation: { id: "calc-1", customer_id: null, total_amount: 100 } });
  const response = await createOrder({ request: request("/api/orders", "POST", {
    companyId: COMPANY, calculationId: "calc-1",
  }), env: { DB: db } });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_idempotency_key" });
  assert.equal(db.batches.length, 0);
});

test("creating an order rejects a calculation linked to a different customer", async () => {
  const db = makeDb({
    role: "manager",
    customer: { id: "customer-2" },
    calculation: { id: "calc-1", customer_id: "customer-1", total_amount: 12500 },
  });
  const response = await createOrder({
    request: request("/api/orders", "POST", {
      companyId: COMPANY,
      customerId: "customer-2",
      calculationId: "calc-1",
      idempotencyKey: "order-request-123456",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "calculation_customer_mismatch" });
  assert.equal(db.batches.length, 0);
});

test("creating an order rejects a calculation from another company without writes", async () => {
  const db = makeDb({ role: "manager", calculation: null });
  const response = await createOrder({
    request: request("/api/orders", "POST", { companyId: COMPANY, calculationId: "foreign-calc", idempotencyKey: "order-request-123456" }),
    env: { DB: db },
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "calculation_not_found" });
  assert.equal(db.batches.length, 0);
});


test("manager can clear an order address and notes explicitly", async () => {
  const db = makeDb({ role: "manager" });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", {
      companyId: COMPANY, orderId: "order-1", address: "", notes: "",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal(db.batches.length, 1);
  const update = db.batches[0][0];
  assert.match(update.sql, /CASE WHEN \? = 1 THEN \?/);
  assert.deepEqual(update.boundValues(), [1, null, 1, null, "order-1", COMPANY, "assigned", USER.id, USER.id]);
  assert.match(update.sql, /actor_m\.is_active = 1/);
});


test("manager can schedule an order and the change is recorded", async () => {
  const db = makeDb({ role: "manager", order: { id: "order-1", status: "assigned", assignedTo: USER.id, scheduledAt: null } });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", scheduledAt: 1790000000 }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal(db.batches.length, 1);
  assert.equal(db.batches[0].length, 2);
  assert.match(db.batches[0][0].sql, /SET scheduled_at = \?/);
  assert.deepEqual(db.batches[0][0].boundValues(), [1790000000, "order-1", COMPANY, "assigned", USER.id, USER.id]);
  assert.match(db.batches[0][0].sql, /actor_m\.is_active = 1/);
});

test("schedule update is conditional on the order remaining open and assigned as read", async () => {
  const db = makeDb({
    role: "manager",
    order: { id: "order-1", status: "assigned", assignedTo: USER.id },
    batchResults: [{ meta: { changes: 0 } }, { meta: { changes: 0 } }],
  });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", scheduledAt: 1790000000 }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_changed_concurrently" });
  assert.match(db.batches[0][0].sql, /AND status = \? AND assigned_to IS \? AND EXISTS/);
});

test("order detail update fails closed when the database omits change metadata", async () => {
  const db = makeDb({
    role: "manager",
    order: { id: "order-1", status: "assigned", assignedTo: USER.id },
    batchResults: [{} , {}],
  });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", notes: "Updated" }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_changed_concurrently" });
  assert.equal(db.batches.length, 1);
});

test("details update is conditional on the order remaining open and assigned as read", async () => {
  const db = makeDb({
    role: "manager",
    order: { id: "order-1", status: "assigned", assignedTo: USER.id },
    batchResults: [{ meta: { changes: 0 } }, { meta: { changes: 0 } }],
  });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", notes: "Updated" }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_changed_concurrently" });
  assert.match(db.batches[0][0].sql, /AND status = \? AND assigned_to IS \? AND EXISTS/);
});

test("combined order updates depend on the preceding state write and active manager membership", async () => {
  const db = makeDb({
    role: "manager",
    order: { id: "order-1", status: "assigned", assignedTo: USER.id },
    batchResults: [
      { meta: { changes: 0 } }, { meta: { changes: 0 } },
      { meta: { changes: 0 } }, { meta: { changes: 0 } },
    ],
  });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", {
      companyId: COMPANY, orderId: "order-1", status: "in_progress", scheduledAt: 1790000000,
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_changed_concurrently" });
  const [stateUpdate, stateEvent, scheduleUpdate] = db.batches[0];
  assert.match(stateUpdate.sql, /actor_m\.is_active = 1/);
  assert.match(stateUpdate.sql, /actor_m\.role IN \('owner', 'administrator', 'manager'\)/);
  assert.match(scheduleUpdate.sql, /AND changes\(\) = 1/);
  assert.match(scheduleUpdate.sql, /actor_m\.is_active = 1/);
  assert.deepEqual(scheduleUpdate.boundValues().slice(-1), [USER.id]);
  assert.match(stateEvent.sql, /WHERE changes\(\) = 1/);
});

test("manager can clear an order schedule", async () => {
  const db = makeDb({ role: "manager", order: { id: "order-1", status: "assigned", assignedTo: USER.id, scheduledAt: 1790000000 } });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", scheduledAt: null }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal(db.batches[0][0].boundValues()[0], null);
});

test("executor cannot change the order schedule", async () => {
  const db = makeDb({ role: "executor" });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", scheduledAt: 1790000000 }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.batches.length, 0);
});

test("invalid order schedule is rejected without writes", async () => {
  const db = makeDb({ role: "manager" });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", scheduledAt: "not-a-time" }),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_schedule" });
  assert.equal(db.batches.length, 0);
});


test("reopening an assigned order clears its executor and records reassignment", async () => {
  const db = makeDb({
    role: "manager",
    order: { id: "order-1", status: "assigned", assignedTo: "executor-2" },
  });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", {
      companyId: COMPANY, orderId: "order-1", status: "new",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal(db.batches.length, 1);
  assert.equal(db.batches[0].length, 3);
  assert.match(db.batches[0][0].sql, /SET status = \?, assigned_to = NULL/);
  assert.match(db.batches[0][1].sql, /INSERT INTO order_events/);
  assert.deepEqual(db.batches[0][1].boundValues().slice(4), ["assigned", "executor-2", null]);
});


test("executor status changes recheck active executor membership inside the update", async () => {
  const db = makeDb({
    role: "executor",
    order: { id: "order-1", status: "in_progress", assignedTo: USER.id },
  });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", {
      companyId: COMPANY, orderId: "order-1", status: "completed",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const update = db.batches[0][0];
  assert.match(update.sql, /actor_m\.is_active = 1/);
  assert.match(update.sql, /actor_m\.role = 'executor'/);
  assert.deepEqual(update.boundValues(), ["completed", "order-1", COMPANY, "in_progress", USER.id, USER.id]);
});

test("manager cannot cancel an order while active payments remain", async () => {
  const db = makeDb({
    role: "manager",
    order: { id: "order-1", status: "assigned", assignedTo: USER.id, activePaidAmount: 5000 },
  });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", {
      companyId: COMPANY, orderId: "order-1", status: "cancelled",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_has_active_payments" });
  assert.equal(db.batches.length, 0);
});

test("manager can cancel an order after all payment entries were reversed", async () => {
  const db = makeDb({
    role: "manager",
    order: { id: "order-1", status: "assigned", assignedTo: USER.id, activePaidAmount: 0 },
  });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", {
      companyId: COMPANY, orderId: "order-1", status: "cancelled",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal(db.batches.length, 1);
  const update = db.batches[0][0];
  assert.match(update.sql, /NOT EXISTS \(SELECT 1 FROM order_payments/);
  assert.match(update.sql, /r\.id IS NULL/);
  assert.match(update.sql, /actor_m\.is_active = 1/);
});


test("executor cannot cancel their assigned order while active payments remain", async () => {
  const db = makeDb({
    role: "executor",
    order: { id: "order-1", status: "in_progress", assignedTo: USER.id, activePaidAmount: 2500 },
  });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", {
      companyId: COMPANY, orderId: "order-1", status: "cancelled",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_has_active_payments" });
  assert.equal(db.batches.length, 0);
});

test("client cannot override the server total when creating an order from a saved calculation", async () => {
  const db = makeDb({
    role: "manager",
    calculation: { id: "calc-1", customer_id: "customer-1", total_amount: 12500 },
    batchResults: [
      { meta: { changes: 1 } }, { meta: { changes: 1 } },
      { results: [{ id: "order-1", customerId: "customer-1", calculationId: "calc-1",
        createdBy: USER.id, scheduledAt: null, address: null, notes: null, priceAmount: 12500 }] },
    ],
  });
  const response = await createOrder({
    request: request("/api/orders", "POST", {
      companyId: COMPANY,
      calculationId: "calc-1",
      idempotencyKey: "order-request-123456",
      priceAmount: 1,
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  assert.equal(db.batches[0][0].boundValues()[8], 12500);
});

test("executor order list omits payment totals and payment status in SQL projection", async () => {
  const db = makeDb({ role: "executor" });
  const response = await listOrders({ request: request("/api/orders?companyId=company-1"), env: { DB: db } });
  assert.equal(response.status, 200);
  const query = db.calls[0];
  assert.match(query.sql, /CASE WHEN \? = 1 THEN NULL ELSE o\.price_amount END AS priceAmount/);
  assert.doesNotMatch(query.sql, /u\.email AS executorEmail/);
  assert.match(query.sql, /CASE WHEN \? = 1 THEN NULL ELSE COALESCE\(pay\.paidAmount, 0\) END AS paidAmount/);
  assert.match(query.sql, /CASE WHEN \? = 1 THEN NULL ELSE MAX\(0, o\.price_amount - COALESCE\(pay\.paidAmount, 0\)\) END AS balanceAmount/);
  assert.match(query.sql, /CASE WHEN \? = 1 THEN NULL[\s\S]*END AS paymentStatus/);
  assert.deepEqual(query.values.slice(0, 3), [1, 1, 1]);
});

test("manager cannot edit scheduling or details after an order is completed", async () => {
  const db = makeDb({ role: "manager", order: { id: "order-1", status: "completed", assignedTo: USER.id } });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", scheduledAt: 1800000000 }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_closed" });
  assert.equal(db.batches.length, 0);
});

test("manager cannot edit order details after cancellation without reopening it", async () => {
  const db = makeDb({ role: "manager", order: { id: "order-1", status: "cancelled", assignedTo: null } });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", { companyId: COMPANY, orderId: "order-1", notes: "Changed" }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_closed" });
  assert.equal(db.batches.length, 0);
});

test("idempotent order retry returns the original order after subscription expiry", async () => {
  const db = makeDb({
    role: "manager",
    calculation: { id: "calc-1", customer_id: "customer-1", total_amount: 12500 },
    subscription: {
      status: "expired", periodStartedAt: 1800000000, periodEndsAt: 1800000100,
      cancelAtPeriodEnd: 0, planActive: 1, maxOrdersPerPeriod: 10,
    },
    priorOrder: {
      id: "order-original", status: "completed", customerId: "customer-1", calculationId: "calc-1",
      createdBy: USER.id, scheduledAt: null, address: "СПб", notes: null, priceAmount: 12500,
    },
  });
  const response = await createOrder({ request: request("/api/orders", "POST", {
    companyId: COMPANY, calculationId: "calc-1",
    idempotencyKey: "order-request-replay-123", address: "СПб",
  }), env: { DB: db } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true, order: { id: "order-original", status: "completed" }, replayed: true,
  });
  assert.equal(db.batches.length, 0, "a replay must not attempt a second insert");
});

test("order creation is blocked server-side when the subscription order limit is reached", async () => {
  const db = makeDb({
    role: "manager",
    calculation: { id: "calc-1", customer_id: null, total_amount: 12500 },
    subscription: {
      status: "active", periodStartedAt: 1800000000, periodEndsAt: 1900000000,
      cancelAtPeriodEnd: 0, planActive: 1, maxOrdersPerPeriod: 10,
    },
    orderCount: 10,
  });
  const response = await createOrder({ request: request("/api/orders", "POST", {
    companyId: COMPANY, calculationId: "calc-1", idempotencyKey: "order-request-limit-123",
  }), env: { DB: db } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "order_limit_reached", limit: 10 });
  assert.equal(db.batches.length, 0);
});

test("expired subscriptions cannot create orders through direct API calls", async () => {
  const db = makeDb({
    role: "manager",
    calculation: { id: "calc-1", customer_id: null, total_amount: 12500 },
    subscription: {
      status: "expired", periodStartedAt: 1800000000, periodEndsAt: 1800000100,
      cancelAtPeriodEnd: 0, planActive: 1, maxOrdersPerPeriod: null,
    },
  });
  const response = await createOrder({ request: request("/api/orders", "POST", {
    companyId: COMPANY, calculationId: "calc-1", idempotencyKey: "order-request-expired-123",
  }), env: { DB: db } });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "subscription_expired" });
  assert.equal(db.batches.length, 0);
});



test("unknown membership roles cannot read the company order list", async () => {
  const db = makeDb({ role: "unexpected-role" });
  const response = await listOrders({
    request: request("/api/orders?companyId=company-1"),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.calls.length, 0, "unknown roles must be rejected before order or payment data is queried");
});

test("unknown membership roles cannot inspect or modify an order", async () => {
  const db = makeDb({ role: "unexpected-role" });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", {
      companyId: COMPANY, orderId: "order-1", status: "cancelled",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.batches.length, 0);
});


test("order list query rechecks active membership and current role in the data read", async () => {
  const db = makeDb({ role: "manager" });
  const response = await listOrders({ request: request("/api/orders?companyId=company-1"), env: { DB: db } });
  assert.equal(response.status, 200);
  const query = db.calls[0];
  assert.match(query.sql, /EXISTS \(\s*SELECT 1 FROM company_memberships actor_m[\s\S]*actor_m\.is_active = 1 AND actor_m\.role = \?/);
  assert.deepEqual(query.values.slice(5, 8), [COMPANY, USER.id, "manager"]);
});


test("order creation atomically rechecks active management membership and tenant-owned records", async () => {
  const db = makeDb({
    role: "manager",
    calculation: { id: "calc-1", customer_id: "customer-1", total_amount: 12500 },
    batchResults: [{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { results: [] }],
  });
  const response = await createOrder({
    request: request("/api/orders", "POST", {
      companyId: COMPANY, calculationId: "calc-1", idempotencyKey: "order-request-race-123",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 500);
  const insert = db.batches[0][0];
  assert.match(insert.sql, /actor_m\.is_active = 1/);
  assert.match(insert.sql, /actor_m\.role IN \('owner', 'administrator', 'manager'\)/);
  assert.match(insert.sql, /c\.company_id = \? AND c\.id = \? AND c\.customer_id IS \?/);
  assert.match(insert.sql, /customer_row\.company_id = \? AND customer_row\.id = \?/);
  assert.match(insert.sql, /actor_m\.company_id = \?\s+AND actor_m\.user_id = \?/);
  assert.deepEqual(insert.boundValues().slice(-12), [
    "order-request-race-123", null, COMPANY, COMPANY, COMPANY, USER.id, COMPANY, "calc-1", "customer-1", "customer-1", COMPANY, "customer-1",
  ]);
});


test("order patch state read rechecks active membership and current role", async () => {
  const db = makeDb({ role: "manager" });
  const response = await updateOrder({
    request: request("/api/orders", "PATCH", {
      companyId: COMPANY, orderId: "order-1", status: "in_progress",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const stateRead = db.firstCalls.find(call => call.sql.includes("FROM orders o") && call.sql.includes("actor_m"));
  assert.ok(stateRead, "order state must be read only while actor membership remains active");
  assert.match(stateRead.sql, /actor_m\.is_active = 1/);
  assert.match(stateRead.sql, /actor_m\.role = \?/);
  assert.deepEqual(stateRead.values, ["order-1", COMPANY, USER.id, "manager"]);
});

test("payment filters reject executor probes and unknown values", async () => {
  for (const [role, payment, expected] of [
    ["executor", "outstanding", 403], ["executor", "paid", 403],
    ["manager", "unknown", 400], ["manager", "", 400],
  ]) {
    const db = makeDb({ role });
    const response = await listOrders({
      request: request("/api/orders?companyId=company-1&payment=" + payment),
      env: { DB: db },
    });
    assert.equal(response.status, expected);
    assert.ok(!db.calls.some(call => call.sql.includes("FROM orders o")));
  }
});

test("repeat series rejects missing duration, changed price and simultaneous customer bookings",async t=>{
 const {DatabaseSync}=await import("node:sqlite");
 const sql=new DatabaseSync(":memory:");t.after(()=>sql.close());
 const body={companyId:COMPANY,customerId:"customer-1",calculationId:"calc-1",seriesVisit:true,expectedAmount:12500,
  durationMinutes:60,scheduledAt:1900000000,idempotencyKey:"series-request-123456",address:"СПб"};
 const db=makeDb({customer:{id:body.customerId},calculation:{id:"calc-1",customer_id:body.customerId,total_amount:12500}});
 const post=overrides=>createOrder({request:request("/api/orders","POST",{...body,...overrides}),env:{DB:db}});
 assert.equal((await post({durationMinutes:null})).status,400);
 assert.equal((await (await post({expectedAmount:5})).json()).error,"series_price_changed");
 assert.equal(db.batches.length,0);
 assert.equal((await (await post({})).json()).error,"series_slot_unavailable");
 const stmt=db.batches[0][0];
 sql.exec(`
 CREATE TABLE orders(id,company_id,customer_id,calculation_id,created_by,status,scheduled_at,address,notes,price_amount,idempotency_key,duration_minutes,created_at);
 CREATE UNIQUE INDEX uq ON orders(company_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
 CREATE TABLE company_subscriptions(company_id,plan_id,status,trial_ends_at,current_period_ends_at,cancel_at_period_end,current_period_started_at,trial_started_at);
 CREATE TABLE subscription_plans(id,is_active,max_orders_per_period);
 CREATE TABLE company_memberships(company_id,user_id,is_active,role);
 CREATE TABLE calculations(company_id,id,customer_id,total_amount);
 CREATE TABLE customers(company_id,id);
 INSERT INTO customers VALUES('company-1','customer-1');
 INSERT INTO calculations VALUES('company-1','calc-1','customer-1',12500);
 INSERT INTO company_memberships VALUES('company-1','user-1',1,'manager');
 INSERT INTO orders(company_id,customer_id,status,scheduled_at,duration_minutes)
 VALUES('company-1','customer-1','assigned',1899998200,60),('other','customer-1','new',1900000000,60);
 `);
 const insert=()=>sql.prepare(stmt.sql).run(...stmt.boundValues()).changes;
 assert.equal(insert(),0);
 sql.exec("UPDATE orders SET status='cancelled' WHERE company_id='company-1'");
 assert.equal(insert(),1);
 assert.equal(insert(),0);
});

test("series preview and guarded insert agree on travel, team membership and concurrency",async t=>{
 const {DatabaseSync}=await import("node:sqlite");
 const sql=new DatabaseSync(":memory:");t.after(()=>sql.close());
 sql.exec(`
 CREATE TABLE orders(id,company_id,customer_id,calculation_id,created_by,status,scheduled_at,address,notes,price_amount,idempotency_key,duration_minutes,created_at,assigned_to);
 CREATE UNIQUE INDEX uq ON orders(company_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
 CREATE TABLE company_subscriptions(company_id,plan_id,status,trial_ends_at,current_period_ends_at,cancel_at_period_end,current_period_started_at,trial_started_at);
 CREATE TABLE subscription_plans(id,is_active,max_orders_per_period);
 CREATE TABLE company_memberships(company_id,user_id,is_active,role);
 CREATE TABLE users(id,full_name);
 CREATE TABLE calculations(company_id,id,customer_id,total_amount);
 CREATE TABLE customers(company_id,id);
 INSERT INTO customers VALUES('company-1','customer-1');
 INSERT INTO calculations VALUES('company-1','calc-1','customer-1',12500);
 INSERT INTO company_memberships VALUES('company-1','user-1',1,'manager'),('company-1','a',1,'executor'),('company-1','b',0,'executor'),('other','c',1,'executor');
 INSERT INTO users VALUES('a','Анна'),('b','Борис'),('c','Вера');
 INSERT INTO orders(company_id,assigned_to,status,scheduled_at,duration_minutes)
 VALUES('company-1','a','assigned',1899995200,60),('other','a','assigned',1900000000,60);
 `);
 const body={companyId:COMPANY,customerId:"customer-1",calculationId:"calc-1",seriesVisit:true,expectedAmount:12500,seriesWorker:'a',seriesTravel:20,
  durationMinutes:60,scheduledAt:1900000000,idempotencyKey:"series-request-123456",address:"СПб"};
 const db=makeDb({customer:{id:body.customerId},calculation:{id:"calc-1",customer_id:body.customerId,total_amount:12500}});
 const prepare=db.prepare;
 db.prepare=query=>query.includes("json_each")?{bind:(...args)=>({all:()=>({results:sql.prepare(query).all(...args)})})}:prepare(query);
 const lookup=(travel,DB=db)=>listOrders({request:request("/api/orders?companyId=company-1&seriesTimes=1900000000,1900604800&seriesDuration=60&seriesTravel="+travel),env:{DB}});
 assert.equal((await lookup(20,makeDb({role:'executor'}))).status,403);
 assert.equal((await lookup(91)).status,400);
 assert.deepEqual((await (await lookup(20)).json()).availability.map(x=>[x.userId,x.scheduledAt]),[['a',1900000000],['a',1900604800]]);
 assert.deepEqual((await (await lookup(21)).json()).availability.map(x=>x.scheduledAt),[1900604800]);
 const post=overrides=>createOrder({request:request("/api/orders","POST",{...body,...overrides}),env:{DB:db}});
 assert.equal((await post({seriesTravel:-1})).status,400);
 assert.equal((await post({seriesVisit:false})).status,400);
 await post({});
 const [insert,created,assignment]=db.batches[0];
 assert.equal(created.boundValues()[6],"assigned");
 assert.equal(assignment.boundValues()[6],"a");
 const save=()=>sql.prepare(insert.sql).run(...insert.boundValues()).changes;
 sql.exec("UPDATE company_memberships SET is_active=0 WHERE user_id='a'");
 assert.equal(save(),0);
 sql.exec("UPDATE company_memberships SET is_active=1 WHERE user_id='a'; UPDATE orders SET duration_minutes=NULL WHERE company_id='company-1'");
 assert.equal(save(),0);
 sql.exec("UPDATE orders SET status='cancelled' WHERE company_id='company-1'");
 assert.equal(save(),1);
 assert.equal(save(),0);
 assert.equal(sql.prepare("SELECT assigned_to FROM orders WHERE status='assigned' AND company_id='company-1'").get().assigned_to,'a');
});
