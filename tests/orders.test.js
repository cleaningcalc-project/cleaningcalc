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
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM company_memberships") && sql.includes("user_id = ?")) {
            if (sql.includes("SELECT role")) return values[0] === COMPANY ? (values[1] === USER.id ? { role } : { role: "executor" }) : null;
            return { role: "executor" };
          }
          if (sql.includes("FROM orders WHERE")) return order && values[0] === order.id && values[1] === COMPANY ? order : null;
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
