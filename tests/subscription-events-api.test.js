import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet } from "../functions/api/subscription/events.js";

const USER = { id: "owner-1", email: "owner@example.test" };

function makeDb({ role = "owner", events = [], membership = true } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) { values = args; return stmt; },
        async first() {
          calls.push({ type: "first", sql, values });
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM company_memberships")) return membership ? { role } : null;
          return null;
        },
        async all() {
          calls.push({ type: "all", sql, values });
          return { results: events };
        },
      };
      return stmt;
    },
  };
}

function request(companyId = "company-a") {
  return new Request(`https://preview.example.test/api/subscription/events?companyId=${companyId}`, {
    headers: { Cookie: "__Host-ck_session=session" },
  });
}

test("owner and administrator can read sanitized subscription event history for their company", async () => {
  const events = [{
    eventType: "subscription.renewed", processingStatus: "processed",
    receivedAt: 1800000000, processedAt: 1800000001,
  }];
  for (const role of ["owner", "administrator"]) {
    const db = makeDb({ role, events });
    const response = await onRequestGet({ request: request(), env: { DB: db } });
    assert.equal(response.status, 200, role);
    assert.deepEqual(await response.json(), { events });
    const query = db.calls.find(call => call.type === "all");
    assert.deepEqual(query.values, ["company-a", USER.id]);
    assert.match(query.sql, /EXISTS\s*\(\s*SELECT 1 FROM company_memberships actor_m/i);
    assert.match(query.sql, /actor_m\.is_active = 1/);
    assert.match(query.sql, /actor_m\.role IN \('owner', 'administrator'\)/);
    assert.match(query.sql, /LIMIT 50/);
    assert.doesNotMatch(query.sql, /payload_hash|provider_customer_id|provider_subscription_id/i);
  }
});

test("managers and executors cannot read subscription event history", async () => {
  for (const role of ["manager", "executor"]) {
    const db = makeDb({ role });
    const response = await onRequestGet({ request: request(), env: { DB: db } });
    assert.equal(response.status, 403, role);
    assert.equal(db.calls.some(call => call.type === "all"), false);
  }
});

test("a user without active membership in the requested company is denied", async () => {
  const db = makeDb({ membership: false });
  const response = await onRequestGet({ request: request("foreign-company"), env: { DB: db } });
  assert.equal(response.status, 403);
  assert.equal(db.calls.some(call => call.type === "all"), false);
});

test("subscription event history requires authentication", async () => {
  const db = { prepare() { return { bind() { return this; }, async first() { return null; } }; } };
  const response = await onRequestGet({ request: request(), env: { DB: db } });
  assert.equal(response.status, 401);
});

test("company ID is required", async () => {
  const response = await onRequestGet({
    request: new Request("https://preview.example.test/api/subscription/events"),
    env: { DB: makeDb() },
  });
  assert.equal(response.status, 400);
});
