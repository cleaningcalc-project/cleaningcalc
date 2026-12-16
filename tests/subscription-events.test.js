import test from "node:test";
import assert from "node:assert/strict";
import { applyVerifiedSubscriptionEvent } from "../functions/api/_lib/subscription-events.js";

const COMPANY = "company-test";
const EVENT = {
  provider: "testpay",
  providerEventId: "evt-100",
  providerSubscriptionId: "sub-100",
  type: "subscription.renewed",
  occurredAt: 1_800_000_100,
  periodStartedAt: 1_800_000_000,
  periodEndsAt: 1_802_592_000,
  payloadHash: "a".repeat(64),
};

function makeDb({ subscription = { companyId: COMPANY, providerEventAt: 1_800_000_000, updatedAt: 1_800_000_200 }, insertChanges = 1, updateChanges = 1, existingEvent = null } = {}) {
  const calls = [];
  const db = {
    calls,
    prepare(sql) {
      const statement = {
        sql, values: [],
        bind(...values) { this.values = values; return this; },
        async first() {
          calls.push({ type: "first", sql, values: this.values });
          return sql.includes("FROM subscription_events") ? existingEvent : subscription;
        },
      };
      calls.push({ type: "prepare", sql });
      return statement;
    },
    async batch(statements) {
      calls.push({ type: "batch", statements: statements.map(x => ({ sql: x.sql, values: x.values })) });
      return [
        { meta: { changes: insertChanges } },
        { meta: { changes: updateChanges } },
        { meta: { changes: 1 } },
      ];
    },
  };
  return db;
}

test("verified renewal resolves company from provider subscription and updates period", async () => {
  const db = makeDb();
  const result = await applyVerifiedSubscriptionEvent(db, EVENT);
  assert.deepEqual(result, { ok: true, duplicate: false, applied: true, ignored: false });
  const batch = db.calls.find(x => x.type === "batch");
  assert.match(batch.statements[0].sql, /ON CONFLICT\(provider, provider_event_id\) DO NOTHING/);
  assert.match(batch.statements[1].sql, /COALESCE\(provider_event_at, 0\) < \?/);
  assert.match(batch.statements[1].sql, /processing_status = 'received'/);
  assert.deepEqual(batch.statements[0].values.slice(1, 4), ["testpay", "evt-100", COMPANY]);
  assert.ok(batch.statements[1].sql.includes("WHERE id = ? AND provider = ? AND provider_event_id = ?"));
  assert.equal(batch.statements[1].values.at(-3), batch.statements[0].values[0]);
  assert.ok(batch.statements[2].sql.includes("WHERE id = ? AND provider = ? AND provider_event_id = ?"));
  assert.equal(batch.statements[2].values.at(-3), batch.statements[0].values[0]);
});

test("identical provider event retry is acknowledged without applying a second update", async () => {
  const db = makeDb({
    insertChanges: 0,
    existingEvent: {
      companyId: COMPANY, eventType: EVENT.type, payloadHash: EVENT.payloadHash,
    },
  });
  const result = await applyVerifiedSubscriptionEvent(db, EVENT);
  assert.deepEqual(result, { ok: true, duplicate: true, applied: false });
  const batch = db.calls.find(x => x.type === "batch");
  assert.ok(batch.statements[1].sql.includes("WHERE id = ? AND provider = ? AND provider_event_id = ?"));
  assert.equal(batch.statements[1].values.at(-3), batch.statements[0].values[0]);
  assert.ok(batch.statements[2].sql.includes("WHERE id = ? AND provider = ? AND provider_event_id = ?"));
  assert.equal(batch.statements[2].values.at(-3), batch.statements[0].values[0]);
  assert.ok(db.calls.some(call => call.type === "first" && call.sql.includes("FROM subscription_events") && call.sql.includes("payload_hash")));
});

test("reusing a provider event ID with different signed content is rejected", async () => {
  const db = makeDb({
    insertChanges: 0,
    existingEvent: {
      companyId: COMPANY, eventType: EVENT.type, payloadHash: "b".repeat(64),
    },
  });
  const result = await applyVerifiedSubscriptionEvent(db, EVENT);
  assert.deepEqual(result, { ok: false, error: "event_id_conflict" });
});

test("duplicate event without a retrievable ledger row fails closed", async () => {
  const db = makeDb({ insertChanges: 0 });
  const result = await applyVerifiedSubscriptionEvent(db, EVENT);
  assert.deepEqual(result, { ok: false, error: "event_record_unavailable" });
});

test("unknown provider subscription is rejected without inserting an event", async () => {
  const db = makeDb({ subscription: null });
  const result = await applyVerifiedSubscriptionEvent(db, EVENT);
  assert.deepEqual(result, { ok: false, error: "subscription_not_found" });
  assert.equal(db.calls.some(x => x.type === "batch"), false);
});

test("stale event is stored as ignored and cannot overwrite newer subscription state", async () => {
  const db = makeDb({ subscription: { companyId: COMPANY, providerEventAt: EVENT.occurredAt + 1 } });
  const result = await applyVerifiedSubscriptionEvent(db, EVENT);
  assert.deepEqual(result, { ok: true, duplicate: false, applied: false, ignored: true });
  const batch = db.calls.find(x => x.type === "batch");
  assert.equal(batch.statements.length, 2);
  assert.match(batch.statements[1].sql, /processing_status = 'received'/);
});

test("malformed period, hash and event identifiers are rejected before database access", async () => {
  const db = makeDb();
  for (const invalid of [
    { ...EVENT, periodEndsAt: EVENT.periodStartedAt },
    { ...EVENT, payloadHash: "not-a-hash" },
    { ...EVENT, providerEventId: "" },
    { ...EVENT, providerEventId: "evt-\u0001control" },
    { ...EVENT, providerEventId: "evt-\u{1F680}" },
  ]) {
    assert.deepEqual(await applyVerifiedSubscriptionEvent(db, invalid), { ok: false, error: invalid.periodEndsAt === EVENT.periodStartedAt ? "invalid_billing_period" : invalid.payloadHash === "not-a-hash" ? "invalid_event" : "invalid_event" });
  }
  assert.equal(db.calls.length, 0);
});

test("failed payment transitions to past_due without changing billing period", async () => {
  const db = makeDb();
  const result = await applyVerifiedSubscriptionEvent(db, {
    ...EVENT, type: "subscription.payment_failed",
    periodStartedAt: undefined, periodEndsAt: undefined,
  });
  assert.equal(result.applied, true);
  const batch = db.calls.find(x => x.type === "batch");
  assert.match(batch.statements[1].sql, /SET status = \?/);
  assert.deepEqual(batch.statements[1].values.slice(0, 4), ["past_due", EVENT.occurredAt, EVENT.providerEventId, 0]);
});

test("a distinct event with an already-applied provider timestamp is ignored", async () => {
  const db = makeDb({ subscription: { companyId: COMPANY, providerEventAt: EVENT.occurredAt, lastProviderEventId: EVENT.providerEventId } });
  const result = await applyVerifiedSubscriptionEvent(db, { ...EVENT, providerEventId: "evt-099" });
  assert.deepEqual(result, { ok: true, duplicate: false, applied: false, ignored: true });
  const batch = db.calls.find(x => x.type === "batch");
  assert.equal(batch.statements.length, 2);
  assert.equal(batch.statements[0].values[6], "ignored");
});

test("event losing a concurrent ordering race is recorded as ignored, not processed", async () => {
  const db = makeDb({ updateChanges: 0 });
  const result = await applyVerifiedSubscriptionEvent(db, EVENT);
  assert.deepEqual(result, { ok: true, duplicate: false, applied: false, ignored: true });
  const batch = db.calls.find(x => x.type === "batch");
  assert.match(batch.statements[2].sql, /CASE WHEN EXISTS/);
  assert.match(batch.statements[2].sql, /last_provider_event_id = \\?/);
});
