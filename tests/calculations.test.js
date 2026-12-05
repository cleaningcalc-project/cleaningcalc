import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as createCalculation } from "../functions/api/calculations.js";

const USER = { id: "user-1", email: "owner@example.test", full_name: "Test Owner" };
const COMPANY = "company-1";

function makeDb({ role = "owner", rates = { regular: 90, general: 160, after: 220 },
  prices = { windows: 350, fridge: 700, oven: 800, balcony: 900, ironing: 600, supplies: 400 } } = {}) {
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
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM company_memberships")) {
            return values[1] === COMPANY ? { role } : null;
          }
          if (sql.includes("FROM company_settings")) {
            return { rates_json: JSON.stringify(rates), extras_json: JSON.stringify(prices) };
          }
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          return null;
        },
      };
      statement.values = () => values;
      return statement;
    },
    async batch(statements) {
      batches.push(statements.map((statement) => ({
        sql: statement.sql,
        values: statement.values(),
      })));
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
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
