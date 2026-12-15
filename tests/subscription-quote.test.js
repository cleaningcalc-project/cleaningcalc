import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestPost } from "../functions/api/subscription/quote.js";

const USER = { id: "owner-1", email: "owner@example.test" };
const PLAN = {
  code: "pro", displayName: "Профессиональный",
  priceMonthlyRub: 2490, priceYearlyRub: 24900, currency: "RUB",
  maxActiveSeats: 10, maxOrdersPerPeriod: 300, featuresJson: '{"team":true}',
};

function makeDb({ role = "owner", plan = PLAN, authenticated = true } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) { values = args; return stmt; },
        async first() {
          calls.push({ sql, values });
          if (sql.includes("FROM sessions s")) return authenticated ? USER : null;
          if (sql.includes("FROM company_memberships")) return { role };
          if (sql.includes("FROM subscription_plans")) return plan;
          return null;
        },
      };
      return stmt;
    },
  };
}

function request(body, origin = "https://preview.example.test") {
  return new Request("https://preview.example.test/api/subscription/quote", {
    method: "POST",
    headers: {
      Cookie: "__Host-ck_session=session",
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("owner receives a server-priced monthly quote; client amount is ignored", async () => {
  const db = makeDb();
  const response = await onRequestPost({
    request: request({ companyId: "company-a", planCode: "pro", interval: "monthly", amount: 1 }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { quote: {
    planCode: "pro", planName: "Профессиональный", interval: "monthly",
    amountRub: 2490, currency: "RUB", maxActiveSeats: 10,
    maxOrdersPerPeriod: 300, features: { team: true }, informationalOnly: true,
  } });
});

test("yearly quote uses the server-side annual price", async () => {
  const response = await onRequestPost({
    request: request({ companyId: "company-a", planCode: "pro", interval: "yearly" }),
    env: { DB: makeDb() },
  });
  assert.equal((await response.json()).quote.amountRub, 24900);
});

test("executors cannot request billing quotes", async () => {
  const response = await onRequestPost({
    request: request({ companyId: "company-a", planCode: "pro", interval: "monthly" }),
    env: { DB: makeDb({ role: "executor" }) },
  });
  assert.equal(response.status, 403);
});

test("unauthenticated requests are rejected", async () => {
  const response = await onRequestPost({
    request: request({ companyId: "company-a", planCode: "pro", interval: "monthly" }),
    env: { DB: makeDb({ authenticated: false }) },
  });
  assert.equal(response.status, 401);
});

test("inactive or unknown plans are unavailable", async () => {
  const response = await onRequestPost({
    request: request({ companyId: "company-a", planCode: "missing", interval: "monthly" }),
    env: { DB: makeDb({ plan: null }) },
  });
  assert.equal(response.status, 404);
});

test("unapproved prices cannot produce a quote", async () => {
  const response = await onRequestPost({
    request: request({ companyId: "company-a", planCode: "pro", interval: "monthly" }),
    env: { DB: makeDb({ plan: { ...PLAN, priceMonthlyRub: null } }) },
  });
  assert.equal(response.status, 409);
});

test("invalid request and cross-origin calls are rejected before pricing", async () => {
  const db = makeDb();
  const invalid = await onRequestPost({
    request: request({ companyId: "company-a", planCode: "pro", interval: "weekly" }),
    env: { DB: db },
  });
  assert.equal(invalid.status, 400);
  const crossOrigin = await onRequestPost({
    request: request({ companyId: "company-a", planCode: "pro", interval: "monthly" }, "https://attacker.example"),
    env: { DB: db },
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(db.calls.length, 0);
});

test("administrator can request a server-priced quote; manager cannot", async () => {
 const administrator=await onRequestPost({
  request:request({companyId:"company-a",planCode:"pro",interval:"monthly"}),
  env:{DB:makeDb({role:"administrator"})},
 });
 assert.equal(administrator.status,200);
 const manager=await onRequestPost({
  request:request({companyId:"company-a",planCode:"pro",interval:"monthly"}),
  env:{DB:makeDb({role:"manager"})},
 });
 assert.equal(manager.status,403);
});
