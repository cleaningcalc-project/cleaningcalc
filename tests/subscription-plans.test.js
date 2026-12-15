import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet as getPlans } from "../functions/api/subscription/plans.js";

const USER = { id: "owner-1", email: "owner@example.test" };

function makeDb({ role = "owner", plans = [], membership = true } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) { values = args; return stmt; },
        async first() {
          calls.push({ method: "first", sql, values });
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM company_memberships")) return membership ? { role } : null;
          return null;
        },
        async all() {
          calls.push({ method: "all", sql, values });
          return { results: plans };
        },
      };
      return stmt;
    },
  };
}

function request(companyId = "company-a") {
  return new Request(`https://preview.example.test/api/subscription/plans?companyId=${companyId}`, {
    headers: { Cookie: "__Host-ck_session=session" },
  });
}

test("owner and administrator can read active plans without internal JSON fields", async () => {
  const plans = [{
    code: "starter", displayName: "Старт", priceMonthlyRub: 990,
    priceYearlyRub: 9900, currency: "RUB", maxActiveSeats: 3,
    maxOrdersPerPeriod: 30, featuresJson: '{"quotes":true}',
  }];
  for (const role of ["owner", "administrator"]) {
    const response = await getPlans({ request: request(), env: { DB: makeDb({ role, plans }) } });
    assert.equal(response.status, 200, role);
    assert.deepEqual(await response.json(), { plans: [{
      code: "starter", displayName: "Старт", priceMonthlyRub: 990,
      priceYearlyRub: 9900, currency: "RUB", maxActiveSeats: 3,
      maxOrdersPerPeriod: 30, features: { quotes: true },
    }] });
  }
});

test("managers and executors cannot read company plan catalog", async () => {
  for (const role of ["manager", "executor"]) {
    const db = makeDb({ role });
    const response = await getPlans({ request: request(), env: { DB: db } });
    assert.equal(response.status, 403, role);
    assert.equal(db.calls.some(call => call.method === "all"), false);
  }
});

test("a user without active membership in the requested company is denied", async () => {
  const db = makeDb({ membership: false });
  const response = await getPlans({ request: request("foreign-company"), env: { DB: db } });
  assert.equal(response.status, 403);
  assert.equal(db.calls.some(call => call.method === "all"), false);
});

test("plan catalog returns an empty list until plans are activated", async () => {
  const response = await getPlans({ request: request(), env: { DB: makeDb() } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { plans: [] });
});

test("plan catalog requires authentication", async () => {
  const db = { prepare() { return { bind() { return this; }, async first() { return null; }, async all() { return { results: [] }; } }; } };
  const response = await getPlans({ request: request(), env: { DB: db } });
  assert.equal(response.status, 401);
});
