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

test("active subscription without a period end cannot create orders", async () => {
  const db = fakeDb(ACTIVE_WITHOUT_END);
  assert.deepEqual(await checkOrderCreationEntitlement(db, "company-1", NOW), {
    allowed: false, reason: "subscription_expired",
  });
  assert.equal(db.calls.length, 1);
});

test("active subscription without a period end cannot add seats", async () => {
  const db = fakeDb(ACTIVE_WITHOUT_END);
  assert.deepEqual(await checkSeatCreationEntitlement(db, "company-1", NOW), {
    allowed: false, reason: "subscription_expired",
  });
  assert.equal(db.calls.length, 1);
});

test("active subscription without a period end cannot accept invitations", async () => {
  const db = fakeDb(ACTIVE_WITHOUT_END);
  assert.deepEqual(await checkInvitationAcceptanceEntitlement(db, "company-1", NOW), {
    allowed: false, reason: "subscription_expired",
  });
  assert.equal(db.calls.length, 1);
});
