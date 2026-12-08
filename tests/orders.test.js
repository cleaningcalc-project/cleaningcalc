import assert from "node:assert/strict";
import { test } from "node:test";
import {
  onRequestGet as listOrders,
  onRequestPost as createOrder,
  onRequestPatch as updateOrder,
} from "../functions/api/orders.js";

const USER = { id: "user-1", email: "user@example.test", full_name: "Test User" };
const COMPANY = "company-1";

function makeDb({ role = "manager", order = { id: "order-1", status: "assigned", assignedTo: USER.id }, customer = null, calculation = null } = {}) {
  const calls = [];
  const batches = [];
  return {
    calls, batches,
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) { values = args; return stmt; },
        boundValues() { return values; },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM company_memberships") && sql.includes("user_id = ?")) {
            if (sql.includes("SELECT role")) return values[0] === COMPANY ? (values[1] === USER.id ? { role } : { role: "executor" }) : null;
            return { role: "executor" };
          }
          if (sql.includes("FROM orders o WHERE")) return order && values[0] === order.id && values[1] === COMPANY ? { activePaidAmount: 0, ...order } : null;
          if (sql.includes("FROM customers WHERE")) return customer;
          if (sql.includes("FROM calculations WHERE")) return calculation;
          return null;
        },
        async all() { calls.push({ sql, values }); return { results: [{ id: "order-1" }] }; },
        async run() { calls.push({ sql, values }); return { success: true, meta: { changes: 1 } }; },
      };
      return stmt;
    },
    async batch(statements) { batches.push(statements); return []; },
  };
}

function request(path, method = "GET", body) {
  const headers = { Cookie: "__Host-ck_session=session", Origin: "https://preview.example.test" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request("https://preview.example.test" + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test("executor order list is restricted to their own assignment", async () => {
  const db = makeDb({ role: "executor" });
  const response = await listOrders({ request: request("/api/orders?companyId=company-1"), env: { DB: db } });
  assert.equal(response.status, 200);
  assert.match(db.calls[0].sql, /o\.assigned_to = \?/);
  assert.deepEqual(db.calls[0].values, [COMPANY, "", "", 1, USER.id, 50]);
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
  assert.equal(response.status, 400);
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


test("calendar order query is bounded to the requested half-open schedule range", async () => {
  const db = makeDb({ role: "manager" });
  const response = await listOrders({
    request: request("/api/orders?companyId=company-1&scheduledFrom=1790000000&scheduledTo=1790604800&limit=100"),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.match(db.calls[0].sql, /o\.scheduled_at >= \? AND o\.scheduled_at < \?/);
  assert.deepEqual(db.calls[0].values, [COMPANY, "", "", 0, USER.id, 1790000000, 1790604800, 100]);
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
    request: request("/api/orders", "POST", { companyId: COMPANY, priceAmount: 1, address: "СПб" }),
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
  });
  const response = await createOrder({
    request: request("/api/orders", "POST", {
      companyId: COMPANY,
      calculationId: "calc-1",
      priceAmount: 1,
      address: "СПб",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  assert.equal(db.batches.length, 1);
  assert.equal(db.batches[0].length, 2);
  assert.match(db.batches[0][0].sql, /INSERT INTO orders/);
  assert.deepEqual(db.batches[0][0].boundValues().slice(1, 5), [
    COMPANY, "customer-1", "calc-1", USER.id,
  ]);
  assert.equal(db.batches[0][0].boundValues().at(-1), 12500);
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
    request: request("/api/orders", "POST", { companyId: COMPANY, calculationId: "foreign-calc" }),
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
  assert.deepEqual(update.boundValues(), [1, null, 1, null, "order-1", COMPANY]);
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
  assert.deepEqual(db.batches[0][0].boundValues(), [1790000000, "order-1", COMPANY]);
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
  });
  const response = await createOrder({
    request: request("/api/orders", "POST", {
      companyId: COMPANY,
      calculationId: "calc-1",
      priceAmount: 1,
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  assert.equal(db.batches[0][0].boundValues().at(-1), 12500);
});


// Order-event history has a separate read endpoint, so verify its tenant and executor
// authorization independently from the order-list and order-update routes.
import { onRequestGet as listOrderEvents } from "../functions/api/orders/events.js";

function makeEventDb({ user = USER, membership = { role: "executor" }, assignedTo = USER.id } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) { values = args; return stmt; },
        async first() {
          calls.push({ kind: "first", sql, values });
          if (sql.includes("FROM sessions s")) return user;
          if (sql.includes("FROM company_memberships")) return membership;
          if (sql.includes("FROM orders")) return { assignedTo };
          return null;
        },
        async all() {
          calls.push({ kind: "all", sql, values });
          return { results: [{ id: "event-1", eventType: "created" }] };
        },
      };
      return stmt;
    },
  };
}

test("executor can read event history only for an order assigned to their own account", async () => {
  const db = makeEventDb();
  const response = await listOrderEvents({
    request: request("/api/orders/events?companyId=company-1&orderId=order-1"),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { events: [{ id: "event-1", eventType: "created" }] });
  assert.deepEqual(db.calls.find((call) => call.kind === "all").values, [COMPANY, "order-1"]);
});

test("executor cannot read event history for another employee's order", async () => {
  const db = makeEventDb({ assignedTo: "another-user" });
  const response = await listOrderEvents({
    request: request("/api/orders/events?companyId=company-1&orderId=order-1"),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.calls.some((call) => call.kind === "all"), false);
});

test("users without active company membership cannot read order event history", async () => {
  const db = makeEventDb({ membership: null });
  const response = await listOrderEvents({
    request: request("/api/orders/events?companyId=company-1&orderId=order-1"),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.calls.some((call) => call.kind === "all"), false);
});

test("manager can read event history for any order in their own company", async () => {
  const db = makeEventDb({ membership: { role: "manager" }, assignedTo: "another-user" });
  const response = await listOrderEvents({
    request: request("/api/orders/events?companyId=company-1&orderId=order-1"),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal(db.calls.some((call) => call.kind === "all"), true);
});

test("order event history rejects missing or oversized identifiers before database access", async () => {
  const db = makeEventDb();
  const missing = await listOrderEvents({
    request: request("/api/orders/events?companyId=company-1"),
    env: { DB: db },
  });
  assert.equal(missing.status, 400);
  const oversized = await listOrderEvents({
    request: request("/api/orders/events?companyId=company-1&orderId=" + "x".repeat(65)),
    env: { DB: db },
  });
  assert.equal(oversized.status, 400);
  assert.equal(db.calls.some((call) => call.kind === "all"), false);
  assert.equal(db.calls.every((call) => call.kind === "first" && call.sql.includes("FROM sessions s")), true);
});
