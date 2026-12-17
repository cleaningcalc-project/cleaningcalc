import assert from "node:assert/strict";
import { test } from "node:test";

import {
  onRequestGet as listCustomers,
  onRequestPost as createCustomer,
  onRequestPut as updateCustomer,
} from "../functions/api/customers.js";

const USER = { id: "user-1", email: "owner@example.test", full_name: "Test Owner" };
const COMPANY = "company-1";

function makeDb({ role = "owner", companyId = COMPANY, changes = 1, includeChangeMetadata = true } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        values: () => values,
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          if (sql.includes("FROM company_memberships")) {
            return values[0] === USER.id && values[1] === companyId ? { role } : null;
          }
          return null;
        },
        async all() {
          calls.push({ kind: "all", sql, values });
          return { results: [{ id: "customer-1", name: "Test Client", calculationsCount: 2 }] };
        },
        async run() {
          if (sql.includes("auth_rate_limits")) return { success: true, meta: { changes: 1 } };
          calls.push({ kind: "run", sql, values });
          return includeChangeMetadata ? { success: true, meta: { changes } } : { success: true };
        },
      };
      return statement;
    },
  };
}

function request(path, method = "GET", body) {
  const headers = {
    Cookie: "__Host-ck_session=test-session",
    Origin: "https://preview.example.test",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`https://preview.example.test${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const profile = { companyId: COMPANY, name: "Test Client", phone: "+79990000000", city: "СПб" };

test("customer directory is limited to the selected company and supports search", async () => {
  const db = makeDb();
  const response = await listCustomers({
    request: request(`/api/customers?companyId=${COMPANY}&q=Test`),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).customers[0].id, "customer-1");
  const pattern = "*[tT][eE][sS][tT]*";
  assert.deepEqual(db.calls[0].values, [COMPANY, USER.id, "Test", pattern, pattern, pattern, 50]);
  assert.match(db.calls[0].sql, /c\.name GLOB \?/);
  assert.match(db.calls[0].sql, /c\.company_id = \?/);
  assert.match(db.calls[0].sql, /actor_m\.is_active = 1/);
});

test("customer creation stores a normalized profile in the authenticated company", async () => {
  const db = makeDb();
  const response = await createCustomer({
    request: request("/api/customers", "POST", { ...profile, name: "  Test Client  " }),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.customer.name, "Test Client");
  assert.equal(db.calls[0].values[1], COMPANY);
  assert.equal(db.calls[0].values[5], USER.id);
  assert.deepEqual(db.calls[0].values.slice(-2), [COMPANY, USER.id]);
  assert.match(db.calls[0].sql, /actor_m\.role IN \('owner', 'administrator', 'manager'\)/);
});

test("customer creation fails closed when the database omits change metadata", async () => {
  const db = makeDb({ includeChangeMetadata: false });
  const response = await createCustomer({
    request: request("/api/customers", "POST", profile),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "customer_write_unconfirmed" });
});

test("customer creation requires a name or phone", async () => {
  const db = makeDb();
  const response = await createCustomer({
    request: request("/api/customers", "POST", { companyId: COMPANY, city: "СПб" }),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  assert.equal(db.calls.length, 0);
});

test("customer updates are scoped by both customer and company IDs", async () => {
  const db = makeDb();
  const response = await updateCustomer({
    request: request("/api/customers", "PUT", { ...profile, customerId: "customer-1", name: "Updated" }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(db.calls[0].values, ["Updated", "+79990000000", "СПб", 0, null, 0, null, "customer-1", COMPANY, USER.id]);
  assert.match(db.calls[0].sql, /WHERE id = \? AND company_id = \?[\s\S]*actor_m\.is_active = 1/);
});

test("a customer from another company cannot be updated", async () => {
  const db = makeDb({ changes: 0 });
  const response = await updateCustomer({
    request: request("/api/customers", "PUT", { ...profile, customerId: "foreign-customer" }),
    env: { DB: db },
  });
  assert.equal(response.status, 404);
});

test("executors cannot read or create customer records", async () => {
  const db = makeDb({ role: "executor" });
  const read = await listCustomers({
    request: request(`/api/customers?companyId=${COMPANY}`),
    env: { DB: db },
  });
  const write = await createCustomer({
    request: request("/api/customers", "POST", profile),
    env: { DB: db },
  });
  assert.equal(read.status, 403);
  assert.equal(write.status, 403);
  assert.equal(db.calls.length, 0);
});

test("customer writes reject requests without a same-origin header", async () => {
  const db = makeDb();
  const req = new Request("https://preview.example.test/api/customers", {
    method: "POST",
    headers: { Cookie: "__Host-ck_session=test-session", "Content-Type": "application/json" },
    body: JSON.stringify(profile),
  });
  const response = await createCustomer({ request: req, env: { DB: db } });
  assert.equal(response.status, 403);
  assert.equal(db.calls.length, 0);
});


test("customer fields above their documented limits are rejected without writes", async () => {
  const db = makeDb();
  const response = await createCustomer({
    request: request("/api/customers", "POST", { ...profile, name: "N".repeat(101) }),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_customer" });
  assert.equal(db.calls.length, 0);
});


test("customer creation rejects non-string profile fields without writes", async () => {
  const db = makeDb();
  const response = await createCustomer({
    request: request("/api/customers", "POST", { ...profile, name: { value: "Injected" } }),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_customer" });
  assert.equal(db.calls.length, 0);
});

test("customer updates reject non-string fields instead of silently clearing saved data", async () => {
  const db = makeDb();
  const response = await updateCustomer({
    request: request("/api/customers", "PUT", { ...profile, name: 123, customerId: "customer-1" }),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_customer" });
  assert.equal(db.calls.length, 0);
});

test("manager may update customer records while executor cannot", async () => {
  const managerDb = makeDb({ role: "manager" });
  const managerResponse = await updateCustomer({
    request: request("/api/customers", "PUT", { ...profile, customerId: "customer-1", name: "Manager update" }),
    env: { DB: managerDb },
  });
  assert.equal(managerResponse.status, 200);
  assert.equal(managerDb.calls.length, 1);

  const executorDb = makeDb({ role: "executor" });
  const executorResponse = await updateCustomer({
    request: request("/api/customers", "PUT", { ...profile, customerId: "customer-1", name: "Unauthorized update" }),
    env: { DB: executorDb },
  });
  assert.equal(executorResponse.status, 403);
  assert.equal(executorDb.calls.length, 0, "executor must not reach customer writes");
});

test("customer directory rejects a company without an active membership", async () => {
  const db = makeDb({ companyId: "company-1" });
  const response = await listCustomers({
    request: request("/api/customers?companyId=another-company"),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.calls.length, 0, "foreign company membership must be checked before querying customer data");
});

test("customer update rejects a foreign company before writing", async () => {
  const db = makeDb({ companyId: COMPANY });
  const response = await updateCustomer({
    request: request("/api/customers", "PUT", {
      ...profile, companyId: "another-company", customerId: "customer-1",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.calls.length, 0);
});
