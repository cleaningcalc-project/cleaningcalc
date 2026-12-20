import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet as getSubscription } from "../functions/api/subscription.js";

const USER = { id: "owner-1", email: "owner@example.test", full_name: "Owner" };

function makeDb({ role = "owner", subscription = null, usage = { activeSeats: 1, pendingInvitations: 2, ordersInPeriod: 3 } } = {}) {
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
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("AS activeSeats")) return usage;
          if (sql.includes("FROM company_subscriptions s")) return subscription;
          if (sql.includes("FROM company_memberships")) return { role };
          return null;
        },
      };
      return stmt;
    },
  };
}

function request(companyId = "company-a") {
  return new Request(`https://preview.example.test/api/subscription?companyId=${companyId}`, {
    headers: { Cookie: "__Host-ck_session=session" },
  });
}

test("subscription overview is available to the company owner", async () => {
  const db = makeDb({
    subscription: {
      status: "active",
      planCode: "pro",
      planName: "Pro",
      priceMonthlyRub: null,
      priceYearlyRub: null,
      currency: "RUB",
      maxActiveSeats: 5,
      maxOrdersPerPeriod: 100,
      featuresJson: '{"orders":true}',
      periodStartedAt: 1800000000,
      periodEndsAt: 1900000000,
      trialStartedAt: null,
      trialEndsAt: null,
      cancelAtPeriodEnd: 0,
      createdAt: 1800000000,
    },
  });
  const response = await getSubscription({ request: request(), env: { DB: db } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.subscription.planCode, "pro");
  assert.deepEqual(body.subscription.features, { orders: true });
  assert.equal(body.subscription.featuresJson, undefined);
  assert.deepEqual(body.usage, { activeSeats: 1, pendingInvitations: 2, seatsReserved: 3, ordersInPeriod: 3 });
});

test("executors cannot access company billing information", async () => {
  const db = makeDb({ role: "executor" });
  const response = await getSubscription({ request: request(), env: { DB: db } });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "forbidden" });
});

test("companies without a subscription are reported as legacy without fabricated plan or price", async () => {
  const db = makeDb({ subscription: null });
  const response = await getSubscription({ request: request(), env: { DB: db } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    subscription: null,
    legacy: true,
    usage: { activeSeats: 1, pendingInvitations: 2, seatsReserved: 3, ordersInPeriod: 3 },
  });
});

test("subscription overview requires an authenticated session", async () => {
  const db = {
    prepare(sql) {
      return { bind() { return this; }, async first() { return null; } };
    },
  };
  const response = await getSubscription({ request: request(), env: { DB: db } });
  assert.equal(response.status, 401);
});

test("administrator can view subscription while manager and executor are denied", async () => {
 const administrator=await getSubscription({request:request(),env:{DB:makeDb({role:"administrator"})}});
 assert.equal(administrator.status,200);
 for (const role of ["manager","executor"]) {
  const response=await getSubscription({request:request(),env:{DB:makeDb({role})}});
  assert.equal(response.status,403,`${role} must not view company billing`);
 }
});

test("subscription overview rejects a company without active membership", async () => {
 const db=makeDb();
 const original=db.prepare;
 db.prepare=(sql)=> {
  const stmt=original(sql);
  if (sql.includes("FROM company_memberships")) return {bind(){return this;},async first(){return null;}};
  return stmt;
 };
 const response=await getSubscription({request:request("another-company"),env:{DB:db}});
 assert.equal(response.status,403);
});


test("subscription usage uses the same period-start fallback as order quota enforcement", async () => {
  for (const { periodStartedAt, trialStartedAt, expected } of [
    { periodStartedAt: 1800000000, trialStartedAt: 1700000000, expected: [1800000000, 1700000000] },
    { periodStartedAt: null, trialStartedAt: 1700000000, expected: [null, 1700000000] },
    { periodStartedAt: null, trialStartedAt: null, expected: [null, null] },
  ]) {
    const db = makeDb({
      subscription: {
        status: "active", planCode: "pro", planName: "Pro",
        priceMonthlyRub: null, priceYearlyRub: null, currency: "RUB",
        maxActiveSeats: 5, maxOrdersPerPeriod: 100, featuresJson: "{}",
        periodStartedAt, periodEndsAt: 1900000000,
        trialStartedAt, trialEndsAt: null, cancelAtPeriodEnd: 0, createdAt: 1800000000,
      },
    });
    const response = await getSubscription({ request: request(), env: { DB: db } });
    assert.equal(response.status, 200);
    const usageQuery = db.calls.find(call => call.sql.includes("AS ordersInPeriod"));
    assert.match(usageQuery.sql, /created_at >= COALESCE\(\?, \?, unixepoch\(\)\)/);
    assert.deepEqual(usageQuery.values, ["company-a", "company-a", "company-a", ...expected, "company-a", USER.id]);
  }
});
test("subscription and usage reads revalidate active billing membership in SQL", async () => {
  const db = makeDb();
  const response = await getSubscription({ request: request("company-a"), env: { DB: db } });
  assert.equal(response.status, 200);

  const subscriptionRead = db.calls.find(call => call.sql.includes("FROM company_subscriptions s"));
  const usageRead = db.calls.find(call => call.sql.includes("AS activeSeats"));
  assert.ok(subscriptionRead);
  assert.ok(usageRead);
  for (const call of [subscriptionRead, usageRead]) {
    assert.match(call.sql, /EXISTS\s*\(\s*SELECT 1 FROM company_memberships actor_m/);
    assert.match(call.sql, /actor_m\.is_active = 1/);
    assert.match(call.sql, /actor_m\.role IN \('owner', 'administrator'\)/);
    assert.equal(call.values.at(-1), USER.id);
  }
  assert.deepEqual(subscriptionRead.values, ["company-a", USER.id]);
  assert.deepEqual(usageRead.values, ["company-a", "company-a", "company-a", null, null, "company-a", USER.id]);
});
