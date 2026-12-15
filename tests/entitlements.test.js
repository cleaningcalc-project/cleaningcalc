import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkOrderCreationEntitlement,
  checkSeatCreationEntitlement,
  checkInvitationAcceptanceEntitlement,
} from "../functions/api/_lib/entitlements.js";

const NOW = 2_000_000_000;

function entitlementDb({ subscription = null, seatsUsed = 0, orderCount = 0 } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          calls.push({ sql, values });
          if (sql.includes("FROM company_subscriptions")) return subscription;
          if (sql.includes("AS seatsUsed")) return { seatsUsed };
          if (sql.includes("AS orderCount")) return { orderCount };
          return null;
        },
      };
      return statement;
    },
  };
}

const active = {
  status: "active",
  trialEndsAt: null,
  trialStartedAt: null,
  periodStartedAt: NOW - 100,
  periodEndsAt: NOW + 100,
  cancelAtPeriodEnd: 0,
  planActive: 1,
  maxOrdersPerPeriod: 10,
  maxActiveSeats: 3,
};

test("companies without a subscription retain explicitly grandfathered access", async () => {
  const db = entitlementDb();
  assert.deepEqual(await checkOrderCreationEntitlement(db, "company-1", NOW), {
    allowed: true, grandfathered: true,
  });
  assert.deepEqual(await checkSeatCreationEntitlement(db, "company-1", NOW), {
    allowed: true, grandfathered: true, seatsUsed: null, limit: null,
  });
  assert.deepEqual(await checkInvitationAcceptanceEntitlement(db, "company-1", NOW), {
    allowed: true, grandfathered: true,
  });
});

test("order limit counts only non-cancelled orders in the current period", async () => {
  const db = entitlementDb({ subscription: active, orderCount: 10 });
  assert.deepEqual(await checkOrderCreationEntitlement(db, "company-1", NOW), {
    allowed: false, reason: "order_limit_reached", limit: 10,
  });
  assert.ok(db.calls.some(call => call.sql.includes("created_at >= ?") && call.values[1] === NOW - 100));
});

test("order usage fallback matches atomic quota SQL when period start is missing", async () => {
  for (const status of ["active", "past_due", "canceled"]) {
    const db = entitlementDb({
      subscription: {
        ...active,
        status,
        periodStartedAt: null,
        trialStartedAt: NOW - 500,
        cancelAtPeriodEnd: status === "canceled" ? 1 : 0,
      },
      orderCount: 0,
    });
    const result = await checkOrderCreationEntitlement(db, "company-1", NOW);
    assert.equal(result.allowed, true);
    assert.ok(db.calls.some(call =>
      call.sql.includes("created_at >= ?") && call.values[1] === NOW - 500
    ), `expected trial-start fallback for ${status}`);
  }
});

test("expired trial and expired paid period block new orders and seats", async () => {
  const expiredTrial = { ...active, status: "trialing", trialEndsAt: NOW };
  const trialDb = entitlementDb({ subscription: expiredTrial });
  assert.equal((await checkOrderCreationEntitlement(trialDb, "company-1", NOW)).reason, "subscription_expired");
  assert.equal((await checkSeatCreationEntitlement(trialDb, "company-1", NOW)).reason, "subscription_expired");

  const expiredPaid = { ...active, periodEndsAt: NOW };
  const paidDb = entitlementDb({ subscription: expiredPaid });
  assert.equal((await checkOrderCreationEntitlement(paidDb, "company-1", NOW)).reason, "subscription_expired");
  assert.equal((await checkSeatCreationEntitlement(paidDb, "company-1", NOW)).reason, "subscription_expired");
});

test("inactive plans block entitlement even when subscription dates are valid", async () => {
  const db = entitlementDb({ subscription: { ...active, planActive: 0 } });
  assert.equal((await checkOrderCreationEntitlement(db, "company-1", NOW)).reason, "plan_unavailable");
  assert.equal((await checkSeatCreationEntitlement(db, "company-1", NOW)).reason, "plan_unavailable");
  assert.equal((await checkInvitationAcceptanceEntitlement(db, "company-1", NOW)).reason, "plan_unavailable");
});

test("pending unexpired invitations reserve seats and expired invitations do not", async () => {
  const fullDb = entitlementDb({ subscription: active, seatsUsed: 3 });
  assert.equal((await checkSeatCreationEntitlement(fullDb, "company-1", NOW)).reason, "seat_limit_reached");

  const availableDb = entitlementDb({ subscription: active, seatsUsed: 2 });
  const result = await checkSeatCreationEntitlement(availableDb, "company-1", NOW);
  assert.equal(result.allowed, true);
  assert.equal(result.seatsUsed, 2);
  assert.equal(result.limit, 3);
  assert.ok(availableDb.calls.some(call => call.sql.includes("expires_at > ?") && call.values[2] === NOW));
});

test("an invitation may convert its reserved seat at the exact plan limit", async () => {
  const db = entitlementDb({ subscription: active, seatsUsed: 3 });
  assert.deepEqual(await checkInvitationAcceptanceEntitlement(db, "company-1", NOW), {
    allowed: true,
  });
});

test("over-limit invitations and immediately canceled subscriptions cannot be accepted", async () => {
  const overLimit = entitlementDb({ subscription: active, seatsUsed: 4 });
  assert.deepEqual(await checkInvitationAcceptanceEntitlement(overLimit, "company-1", NOW), {
    allowed: false, reason: "seat_limit_reached", limit: 3,
  });

  const canceled = entitlementDb({
    subscription: { ...active, status: "canceled", cancelAtPeriodEnd: 0 },
  });
  assert.equal((await checkInvitationAcceptanceEntitlement(canceled, "company-1", NOW)).reason, "subscription_expired");
});

test("a plan downgrade below existing seat usage blocks new seats without deleting memberships", async () => {
  const downgraded = { ...active, maxActiveSeats: 3 };
  const full = entitlementDb({ subscription: downgraded, seatsUsed: 4 });
  assert.deepEqual(await checkSeatCreationEntitlement(full, "company-1", NOW), {
    allowed: false, reason: "seat_limit_reached", seatsUsed: 4, limit: 3, grandfathered: false,
  });
  assert.deepEqual(await checkInvitationAcceptanceEntitlement(full, "company-1", NOW), {
    allowed: false, reason: "seat_limit_reached", limit: 3,
  });
  assert.equal(full.calls.length, 4, "both checks only read the subscription and seat usage; no membership is deleted");
});

test("a zero-order plan blocks all new orders while a null quota remains unlimited", async () => {
  const noOrders = entitlementDb({ subscription: { ...active, maxOrdersPerPeriod: 0 }, orderCount: 0 });
  assert.deepEqual(await checkOrderCreationEntitlement(noOrders, "company-1", NOW), {
    allowed: false, reason: "order_limit_reached", limit: 0,
  });
  const unlimited = entitlementDb({ subscription: { ...active, maxOrdersPerPeriod: null }, orderCount: 100000 });
  assert.deepEqual(await checkOrderCreationEntitlement(unlimited, "company-1", NOW), {
    allowed: true, grandfathered: false,
  });
  assert.equal(unlimited.calls.length, 1, "unlimited plans do not need an order-count query");
});

test("expired subscriptions and ended past-due periods block seats and orders", async () => {
  for (const subscription of [
    { ...active, status: "expired" },
    { ...active, status: "past_due", periodEndsAt: NOW },
    { ...active, status: "canceled", cancelAtPeriodEnd: 1, periodEndsAt: NOW },
  ]) {
    const db = entitlementDb({ subscription });
    assert.equal((await checkOrderCreationEntitlement(db, "company-1", NOW)).reason, "subscription_expired");
    assert.equal((await checkSeatCreationEntitlement(db, "company-1", NOW)).reason, "subscription_expired");
    assert.equal((await checkInvitationAcceptanceEntitlement(db, "company-1", NOW)).reason, "subscription_expired");
  }
});
test("past-due and scheduled-cancellation subscriptions retain access only through paid period", async () => {
  for (const subscription of [
    { ...active, status: "past_due" },
    { ...active, status: "canceled", cancelAtPeriodEnd: 1 },
  ]) {
    const db = entitlementDb({ subscription, seatsUsed: 1 });
    assert.equal((await checkSeatCreationEntitlement(db, "company-1", NOW)).allowed, true);
    assert.equal((await checkInvitationAcceptanceEntitlement(db, "company-1", NOW)).allowed, true);
  }
});


test("order and seat entitlements share exact subscription-expiry boundaries", async () => {
  const cases = [
    { name: "unexpired trial", subscription: { ...active, status: "trialing", trialEndsAt: NOW + 1 }, allowed: true },
    { name: "trial expires at now", subscription: { ...active, status: "trialing", trialEndsAt: NOW }, allowed: false },
    { name: "active without fixed end", subscription: { ...active, periodEndsAt: null }, allowed: true },
    { name: "active period ends at now", subscription: { ...active, periodEndsAt: NOW }, allowed: false },
    { name: "past due within paid period", subscription: { ...active, status: "past_due", periodEndsAt: NOW + 1 }, allowed: true },
    { name: "past due without paid period", subscription: { ...active, status: "past_due", periodEndsAt: null }, allowed: false },
    { name: "scheduled cancellation within paid period", subscription: { ...active, status: "canceled", cancelAtPeriodEnd: 1, periodEndsAt: NOW + 1 }, allowed: true },
    { name: "immediate cancellation", subscription: { ...active, status: "canceled", cancelAtPeriodEnd: 0 }, allowed: false },
    { name: "expired status", subscription: { ...active, status: "expired" }, allowed: false },
    { name: "unknown status", subscription: { ...active, status: "unexpected" }, allowed: false },
  ];

  for (const item of cases) {
    const orderDb = entitlementDb({ subscription: item.subscription, orderCount: 0 });
    const seatDb = entitlementDb({ subscription: item.subscription, seatsUsed: 0 });
    const acceptanceDb = entitlementDb({ subscription: item.subscription, seatsUsed: 0 });
    const order = await checkOrderCreationEntitlement(orderDb, "company-1", NOW);
    const seat = await checkSeatCreationEntitlement(seatDb, "company-1", NOW);
    const acceptance = await checkInvitationAcceptanceEntitlement(acceptanceDb, "company-1", NOW);
    assert.equal(order.allowed, item.allowed, `order: ${item.name}`);
    assert.equal(seat.allowed, item.allowed, `seat: ${item.name}`);
    assert.equal(acceptance.allowed, item.allowed, `invitation acceptance: ${item.name}`);
    if (!item.allowed) {
      assert.equal(order.reason, "subscription_expired", item.name);
      assert.equal(seat.reason, "subscription_expired", item.name);
      assert.equal(acceptance.reason, "subscription_expired", item.name);
    }
  }
});
