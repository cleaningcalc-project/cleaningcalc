import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestGet, onRequestPut } from "../functions/api/settings.js";

const USER = { id: "user-1", email: "owner@example.test", full_name: "Test Owner" };
const COMPANY = "company-1";

function makeDb({ rates = '{"regular":90}', extras = '{"windows":350}', role = "owner", batchChanges = 1 } = {}) {
  const calls = [];
  const batches = [];
  return {
    calls,
    batches,
    async batch(statements) { batches.push(statements); return statements.map(() => ({ meta: { changes: batchChanges } })); },
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        values,
        bind(...args) { values = args; statement.values = args; return statement; },
        async first() {
          calls.push({ sql, values });
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.startsWith("SELECT role FROM company_memberships")) return values[0] === USER.id && values[1] === COMPANY ? { role } : null;
          if (sql.includes("FROM companies c")) return {
            id: COMPANY, name: "Test Cleaning", city: "СПб", phone: "+79990000000",
            rates, extras, validDays: 7,
          };
          return null;
        },
      };
      return statement;
    },
  };
}

function request() {
  return new Request(`https://preview.example.test/api/settings?companyId=${COMPANY}`, {
    headers: { Cookie: "__Host-ck_session=test-session" },
  });
}

test("settings endpoint returns valid company rates and extras", async () => {
  const db = makeDb();
  const response = await onRequestGet({ request: request(), env: { DB: db } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.settings.rates.regular, 90);
  assert.equal(body.settings.extras.windows, 350);
  const companyRead = db.calls.find(call => call.sql.includes("FROM companies c"));
  assert.ok(companyRead);
  assert.match(companyRead.sql, /actor_m\.is_active = 1/);
  assert.match(companyRead.sql, /actor_m\.role IN \('owner', 'administrator', 'manager'\)/);
  assert.deepEqual(companyRead.values, [COMPANY, USER.id]);
});

test("executors cannot read company pricing settings", async () => {
  const response = await onRequestGet({
    request: request(),
    env: { DB: makeDb({ role: "executor" }) },
  });
  assert.equal(response.status, 403);
});

test("settings endpoint returns safe JSON when stored settings JSON is corrupt", async () => {
  const response = await onRequestGet({
    request: request(),
    env: { DB: makeDb({ rates: "{broken-json" }) },
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "invalid_company_settings" });
});

test("settings endpoint rejects non-object settings payloads stored in database", async () => {
  const response = await onRequestGet({
    request: request(),
    env: { DB: makeDb({ rates: "null", extras: "[]" }) },
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "invalid_company_settings" });
});

test("settings remain inaccessible to users outside the selected company", async () => {
  const db = makeDb();
  const response = await onRequestGet({
    request: request(),
    env: { DB: {
      prepare(sql) {
        let values = [];
        const statement = {
          bind(...args) { values = args; return statement; },
          async first() {
            if (sql.includes("FROM sessions s")) return USER;
            if (sql.includes("FROM company_memberships")) return null;
            return null;
          },
        };
        return statement;
      },
    } },
  });
  assert.equal(response.status, 403);
});


function putRequest(body, { origin = "https://preview.example.test" } = {}) {
  const headers = { "Content-Type": "application/json", Cookie: "__Host-ck_session=test-session" };
  if (origin) headers.Origin = origin;
  return new Request("https://preview.example.test/api/settings", {
    method: "PUT", headers, body: JSON.stringify(body),
  });
}

const VALID_SETTINGS = {
  companyId: COMPANY,
  rates: { regular: 90, general: 160, after: 220 },
  extras: { windows: 350, fridge: 700, oven: 800, balcony: 900, ironing: 600, supplies: 400 },
  validDays: 7,
};

test("owner can save company settings and the API writes settings atomically", async () => {
  const db = makeDb();
  const response = await onRequestPut({
    request: putRequest({ ...VALID_SETTINGS, company: { name: "New name", city: "СПб", phone: "+79990000000" } }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal(db.batches.length, 1);
  assert.equal(db.batches[0].length, 2);
  assert.match(db.batches[0][0].sql, /UPDATE company_settings/);
  assert.match(db.batches[0][1].sql, /UPDATE companies/);
  for (const statement of db.batches[0]) {
    assert.match(statement.sql, /EXISTS \(\s*SELECT 1 FROM company_memberships actor_m/);
    assert.match(statement.sql, /actor_m\.is_active = 1/);
    assert.match(statement.sql, /actor_m\.role IN \('owner', 'administrator'\)/);
    assert.equal(statement.values.at(-1), USER.id, "actor id is rechecked in the write statement");
  }
});

test("settings mutation fails closed when the SQL actor guard prevents a write", async () => {
  const db = makeDb({ batchChanges: 0 });
  const response = await onRequestPut({
    request: putRequest({ ...VALID_SETTINGS, company: { name: "Must not save" } }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "settings_update_conflict" });
  assert.equal(db.batches.length, 1);
});

test("managers and executors cannot change company settings", async () => {
  for (const role of ["manager", "executor"]) {
    const db = makeDb({ role });
    const response = await onRequestPut({
      request: putRequest(VALID_SETTINGS),
      env: { DB: db },
    });
    assert.equal(response.status, 403);
    assert.equal(db.batches.length, 0);
  }
});

test("partial company profile updates preserve omitted city and phone fields", async () => {
  const db = makeDb();
  const response = await onRequestPut({
    request: putRequest({ ...VALID_SETTINGS, company: { name: "Renamed company" } }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const companyUpdate = db.batches[0][1];
  assert.match(companyUpdate.sql, /city = CASE WHEN \? = 1 THEN \? ELSE city END/);
  assert.match(companyUpdate.sql, /phone = CASE WHEN \? = 1 THEN \? ELSE phone END/);
  assert.deepEqual(companyUpdate.values, ["Renamed company", 0, null, 0, null, COMPANY, USER.id]);
});

test("company profile fields can still be explicitly cleared", async () => {
  const db = makeDb();
  const response = await onRequestPut({
    request: putRequest({ ...VALID_SETTINGS, company: { name: "Renamed company", city: "", phone: "" } }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const companyUpdate = db.batches[0][1];
  assert.deepEqual(companyUpdate.values, ["Renamed company", 1, null, 1, null, COMPANY, USER.id]);
});

test("settings writes reject requests without a same-origin header", async () => {
  const db = makeDb();
  const response = await onRequestPut({
    request: putRequest(VALID_SETTINGS, { origin: null }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.batches.length, 0);
});


test("partial company profile updates can change city or phone without resending the company name", async () => {
  const db = makeDb();
  const response = await onRequestPut({
    request: putRequest({ ...VALID_SETTINGS, company: { city: "Пушкин" } }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal(db.batches.length, 1);
  assert.equal(db.batches[0].length, 2);
  const companyUpdate = db.batches[0][1];
  assert.match(companyUpdate.sql, /SET city = CASE WHEN \? = 1 THEN \? ELSE city END/);
  assert.match(companyUpdate.sql, /phone = CASE WHEN \? = 1 THEN \? ELSE phone END/);
  assert.deepEqual(companyUpdate.values, [1, "Пушкин", 0, null, COMPANY, USER.id]);
});
