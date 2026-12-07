import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestGet } from "../functions/api/settings.js";

const USER = { id: "user-1", email: "owner@example.test", full_name: "Test Owner" };
const COMPANY = "company-1";

function makeDb({ rates = '{"regular":90}', extras = '{"windows":350}', role = "owner" } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM company_memberships")) return values[0] === USER.id && values[1] === COMPANY ? { role } : null;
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
  const response = await onRequestGet({ request: request(), env: { DB: makeDb() } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.settings.rates.regular, 90);
  assert.equal(body.settings.extras.windows, 350);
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
