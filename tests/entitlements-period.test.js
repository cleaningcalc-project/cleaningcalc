import test from "node:test";
import assert from "node:assert/strict";
import {
  checkOrderCreationEntitlement,
  checkSeatCreationEntitlement,
  checkInvitationAcceptanceEntitlement,
} from "../functions/api/_lib/entitlements.js";

const NOW = 1_800_000_000;
const ACTIVE_WITHOUT_END = {
  status: "active", trialEndsAt: null, periodEndsAt: null,
  periodStartedAt: NOW - 100, cancelAtPeriodEnd: 0,
  planActive: 1, maxOrdersPerPeriod: 100, maxActiveSeats: 10,
};

function fakeDb(subscription) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...values) { calls.push({ sql, values }); return this; },
        async first() { return subscription; },
      };
    },
  };
}

for (const [label, periodEndsAt] of [
  ["missing", null],
  ["malformed", Number.NaN],
  ["non-integer", NOW + 100.5],
  ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
  ["expired", NOW - 1],
]) {
  test(`active subscription with ${label} period end cannot create orders`, async () => {
    const db = fakeDb({ ...ACTIVE_WITHOUT_END, periodEndsAt });
    assert.deepEqual(await checkOrderCreationEntitlement(db, "company-1", NOW), {
      allowed: false, reason: "subscription_expired",
    });
    assert.equal(db.calls.length, 1);
  });

  test(`active subscription with ${label} period end cannot add seats`, async () => {
    const db = fakeDb({ ...ACTIVE_WITHOUT_END, periodEndsAt });
    assert.deepEqual(await checkSeatCreationEntitlement(db, "company-1", NOW), {
      allowed: false, reason: "subscription_expired",
    });
    assert.equal(db.calls.length, 1);
  });

  test(`active subscription with ${label} period end cannot accept invitations`, async () => {
    const db = fakeDb({ ...ACTIVE_WITHOUT_END, periodEndsAt });
    assert.deepEqual(await checkInvitationAcceptanceEntitlement(db, "company-1", NOW), {
      allowed: false, reason: "subscription_expired",
    });
    assert.equal(db.calls.length, 1);
  });
}

test("active subscription with a valid future period end retains entitlements", async () => {
  const subscription = { ...ACTIVE_WITHOUT_END, periodEndsAt: NOW + 3600 };
  const orderDb = fakeDb(subscription);
  assert.deepEqual(await checkOrderCreationEntitlement(orderDb, "company-1", NOW), {
    allowed: true, grandfathered: false,
  });
  const seatDb = fakeDb(subscription);
  const seatResult = await checkSeatCreationEntitlement(seatDb, "company-1", NOW);
  assert.equal(seatResult.allowed, true);
  assert.equal(seatResult.limit, 10);
  const inviteDb = fakeDb(subscription);
  assert.deepEqual(await checkInvitationAcceptanceEntitlement(inviteDb, "company-1", NOW), {
    allowed: true,
  });
});

test("paid order quota window does not fall back to a trial start when paid period start is absent", async () => {
  const subscription = {
    ...ACTIVE_WITHOUT_END,
    periodEndsAt: NOW + 3600,
    periodStartedAt: null,
    trialStartedAt: NOW - 30 * 86400,
    maxOrdersPerPeriod: 100,
  };
  const calls = [];
  const db = {
    calls,
    prepare(sql) {
      return {
        bind(...values) { calls.push({ sql, values }); return this; },
        async first() {
          return sql.includes("COUNT(*)") ? { orderCount: 0 } : subscription;
        },
      };
    },
  };
  assert.deepEqual(await checkOrderCreationEntitlement(db, "company-1", NOW), {
    allowed: true, grandfathered: false,
  });
  assert.equal(calls[1].values[1], NOW);
});
