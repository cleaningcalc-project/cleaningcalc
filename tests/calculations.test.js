import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestGet as listCalculations, onRequestPost as createCalculation } from "../functions/api/calculations.js";

const USER = { id: "user-1", email: "owner@example.test", full_name: "Test Owner" };
const COMPANY = "company-1";

function makeDb({ role = "owner", customer = null, includeChangeMetadata = true, batchChanges = null, rates = { regular: 90, general: 160, after: 220 },
  prices = { windows: 350, fridge: 700, oven: 800, balcony: 900, ironing: 600, supplies: 400 }, calculations = [] } = {}) {
  const batches = [];
  return {
    batches,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) {
          values = args;
          return statement;
        },
        async all() { return { results: calculations }; },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("SELECT role FROM company_memberships")) {
            return values[1] === COMPANY ? { role } : null;
          }
          if (sql.includes("FROM company_settings")) {
            return { rates_json: JSON.stringify(rates), extras_json: JSON.stringify(prices) };
          }
          if (sql.includes("FROM customers")) {
            return customer && customer.companyId === COMPANY && values[0] === customer.id && values[1] === COMPANY ? customer : null;
          }
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          return null;
        },
      };
      statement.values = () => values;
      statement.run = async () => ({ success: true, meta: { changes: 1 } });
      return statement;
    },
    async batch(statements) {
      batches.push(statements.map((statement) => ({
        sql: statement.sql,
        values: statement.values(),
      })));
      return statements.map((_, index) => includeChangeMetadata
        ? ({ success: true, meta: { changes: batchChanges?.[index] ?? (index === 2 ? 0 : 1) } })
        : ({ success: true }));
    },
  };
}

function request(body, { origin = "https://preview.example.test" } = {}) {
  const headers = { Cookie: "__Host-ck_session=test-session" };
  if (origin) headers.Origin = origin;
  return new Request("https://preview.example.test/api/calculations", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function payload(overrides = {}) {
  return {
    companyId: COMPANY,
    type: "regular",
    area: 50,
    rooms: 2,
    bathrooms: 1,
    windowsCount: 4,
    extras: { windows: true },
    ...overrides,
  };
}

test("window washing is charged per explicit window count using the company's saved price", async () => {
  const db = makeDb();
  const response = await createCalculation({
    request: request(payload()),
    env: { DB: db },
  });

  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.calculation.baseAmount, 4500);
  assert.equal(body.calculation.extrasAmount, 1400);
  assert.equal(body.calculation.totalAmount, 5900);
  assert.deepEqual(body.calculation.extras, [
    { key: "windows", quantity: 4, unitPrice: 350, amount: 1400 },
  ]);

  const savedCalculation = db.batches[0][0];
  assert.match(savedCalculation.sql, /INSERT INTO calculations/);
  assert.equal(savedCalculation.values[8], 4, "the submitted number of windows is persisted");
  assert.equal(savedCalculation.values[10], 1400, "the server-computed window price is persisted");
  assert.equal(savedCalculation.values[12], 5900, "the server-computed total is persisted");
});

test("a newly created customer is cleaned up when its calculation insert is not confirmed", async () => {
  const db = makeDb({ batchChanges: [1, 0, 1] });
  const response = await createCalculation({
    request: request(payload({ client: "New customer", phone: "+79990000000" })),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "calculation_write_unconfirmed" });
  const batch = db.batches[0];
  assert.equal(batch.length, 3);
  assert.match(batch[0].sql, /INSERT INTO customers/);
  assert.match(batch[1].sql, /WHERE changes\(\) = 1/);
  assert.match(batch[2].sql, /DELETE FROM customers/);
  assert.match(batch[2].sql, /NOT EXISTS/);
  assert.deepEqual(batch[2].values.slice(1), [COMPANY, COMPANY, batch[0].values[0]]);
  assert.deepEqual(batch[0].values.slice(-2), [COMPANY, USER.id]);
  assert.deepEqual(batch[1].values.slice(-5), [COMPANY, USER.id, batch[0].values[0], batch[0].values[0], COMPANY]);
  assert.match(batch[0].sql, /actor_m\.is_active = 1/);
  assert.match(batch[1].sql, /actor_m\.is_active = 1/);
});

test("customer creation and calculation writes are linked by the previous insert result", async () => {
  const db = makeDb();
  const response = await createCalculation({
    request: request(payload({ client: "New customer", phone: "+79990000000" })),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  const batch = db.batches[0];
  assert.equal(batch.length, 3);
  assert.match(batch[1].sql, /WHERE changes\(\) = 1/);
  assert.match(batch[2].sql, /NOT EXISTS/);
});

test("calculation write fails closed when the database omits change metadata", async () => {
  const db = makeDb({ includeChangeMetadata: false });
  const response = await createCalculation({
    request: request(payload()),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "calculation_write_unconfirmed" });
});

test("calculation ignores client-supplied prices and totals", async () => {
  const db = makeDb();
  const response = await createCalculation({
    request: request(payload({
      windowsCount: 3,
      extras: { windows: true },
      unitPrice: 1,
      windowsPrice: 1,
      total: 1,
      totalAmount: 1,
    })),
    env: { DB: db },
  });

  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.calculation.extrasAmount, 1050);
  assert.equal(body.calculation.totalAmount, 5550);
});

test("windows are not charged when the windows service is unchecked", async () => {
  const db = makeDb();
  const response = await createCalculation({
    request: request(payload({ windowsCount: 6, extras: { windows: false } })),
    env: { DB: db },
  });

  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.calculation.extrasAmount, 0);
  assert.equal(body.calculation.totalAmount, 4500);
  assert.deepEqual(body.calculation.extras, []);
});

test("a user cannot save a calculation for a different company", async () => {
  const db = makeDb();
  const response = await createCalculation({
    request: request(payload({ companyId: "another-company" })),
    env: { DB: db },
  });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "forbidden" });
  assert.equal(db.batches.length, 0, "cross-company data must not be written");
});

test("selected window washing rejects a zero window count", async () => {
  const db = makeDb();
  const response = await createCalculation({
    request: request(payload({ windowsCount: 0, extras: { windows: true } })),
    env: { DB: db },
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_calculation_parameters" });
  assert.equal(db.batches.length, 0, "a selected window service must never be saved with zero quantity");
});

test("window count above the supported maximum is rejected", async () => {
  const db = makeDb();
  const response = await createCalculation({
    request: request(payload({ windowsCount: 101 })),
    env: { DB: db },
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_calculation_parameters" });
  assert.equal(db.batches.length, 0, "invalid input must not be written to D1");
});

test("an executor cannot create a company calculation", async () => {
  const db = makeDb({ role: "executor" });
  const response = await createCalculation({
    request: request(payload()),
    env: { DB: db },
  });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "forbidden" });
  assert.equal(db.batches.length, 0);
});

test("calculation writes reject requests without a same-origin header", async () => {
  const db = makeDb();
  const response = await createCalculation({
    request: request(payload(), { origin: null }),
    env: { DB: db },
  });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "invalid_origin" });
  assert.equal(db.batches.length, 0);
});

test("a calculation can link an existing customer in the same company without creating a duplicate", async () => {
  const customer = { id: "customer-1", companyId: COMPANY, name: "Existing Client", phone: "+79990000000", city: "СПб" };
  const db = makeDb({ customer });
  const response = await createCalculation({
    request: request(payload({ customerId: customer.id, client: "tampered", phone: "tampered" })),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.calculation.client, customer.name);
  assert.equal(body.calculation.phone, customer.phone);
  assert.equal(body.calculation.city, customer.city);
  assert.equal(db.batches[0].length, 1, "only the calculation row is inserted");
  assert.match(db.batches[0][0].sql, /INSERT INTO calculations/);
  assert.match(db.batches[0][0].sql, /actor_m\.is_active = 1/);
  assert.deepEqual(db.batches[0][0].values.slice(-5), [COMPANY, USER.id, customer.id, customer.id, COMPANY]);
  assert.match(db.batches[0][0].sql, /linked_customer\.company_id = \?/);
  assert.equal(db.batches[0][0].values[3], customer.id);
  assert.deepEqual(db.batches[0][0].values.slice(14, 17), [
    customer.name, customer.phone, customer.city,
  ], "the calculation stores contact details as an immutable snapshot");
});

test("a calculation cannot link a customer belonging to another company", async () => {
  const db = makeDb({ customer: { id: "foreign-customer", companyId: "another-company", name: "Foreign" } });
  const response = await createCalculation({
    request: request(payload({ customerId: "foreign-customer" })),
    env: { DB: db },
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "customer_not_found" });
  assert.equal(db.batches.length, 0, "foreign customer IDs must never be written");
});


test("calculation history returns stored contact snapshots and marks legacy rows", async () => {
  const calculations = [
    { id: "legacy", client: "Current customer name", phone: "+79990000000", city: "СПб", contactSnapshotAvailable: 0 },
    { id: "new", client: "Snapshot name", phone: "+79991111111", city: "Пушкин", contactSnapshotAvailable: 1 },
  ];
  const db = makeDb({ calculations });
  const request = new Request("https://preview.example.test/api/calculations?companyId=company-1", {
    headers: { Cookie: "__Host-ck_session=test-session" },
  });
  const response = await listCalculations({ request, env: { DB: db } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.calculations, calculations);
});

test("a city-only calculation keeps its snapshot without creating an incomplete customer record", async () => {
  const db = makeDb();
  const response = await createCalculation({
    request: request(payload({ client: "", phone: "", city: "СПб", extras: { windows: false }, windowsCount: 0 })),
    env: { DB: db },
  });

  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.calculation.customerId, null);
  assert.equal(body.calculation.city, "СПб");
  assert.equal(db.batches[0].length, 1, "city-only contact details must not insert a customer row");
  const savedCalculation = db.batches[0][0];
  assert.match(savedCalculation.sql, /INSERT INTO calculations/);
  assert.equal(savedCalculation.values[3], null, "the calculation is not linked to an incomplete customer");
  assert.deepEqual(savedCalculation.values.slice(14, 17), ["", "", "СПб"], "the contact snapshot is still preserved");
});


test("malformed extras payloads are rejected instead of silently undercharging", async () => {
  const invalidExtras = [
    null,
    [],
    "windows",
    1,
    { windows: "true" },
    { fridge: 1 },
    { unknownService: true },
  ];
  for (const extras of invalidExtras) {
    const db = makeDb();
    const response = await createCalculation({
      request: request(payload({ extras, windowsCount: 4 })),
      env: { DB: db },
    });
    assert.equal(response.status, 400, `extras payload should be rejected: ${JSON.stringify(extras)}`);
    assert.deepEqual(await response.json(), { error: "invalid_extras" });
    assert.equal(db.batches.length, 0, "invalid extras must never create a saved calculation");
  }
});

test("omitted extras remain a valid calculation with no additional services", async () => {
  const db = makeDb();
  const response = await createCalculation({
    request: request(payload({ extras: undefined, windowsCount: 0 })),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.calculation.extrasAmount, 0);
  assert.deepEqual(body.calculation.extras, []);
});


test("calculation INSERT revalidates existing customer ownership in the same SQL write", async () => {
  const customer = { id: "customer-1", companyId: COMPANY, name: "Existing Client", phone: "+79990000000", city: "СПб" };
  const db = makeDb({ customer });
  const response = await createCalculation({
    request: request(payload({ customerId: customer.id })),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  const insert = db.batches[0][0];
  assert.match(insert.sql, /linked_customer\.id = \?/);
  assert.match(insert.sql, /linked_customer\.company_id = \?/);
  assert.deepEqual(insert.values.slice(-5), [COMPANY, USER.id, customer.id, customer.id, COMPANY]);
});
