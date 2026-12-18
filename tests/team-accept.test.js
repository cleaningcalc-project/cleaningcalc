import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as acceptInvitation } from "../functions/api/team/accept.js";

const USER = { id: "user-1", email: "worker@example.test", full_name: "Worker" };

function makeDb({ validInvitation = true, attempts = [1, 1], subscription = null, seatUsage = 0, batchResults = [{ meta: { changes: 1 } }, { meta: { changes: 1 } }] } = {}) {
  const batched = [];
  const rateLimitBuckets = [];
  let rateLimitReads = 0;
  let batchCalls = 0;
  return {
    batched,
    rateLimitBuckets,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        boundValues() { return values; },
        async first() {
          if (sql.includes("FROM company_subscriptions s")) return subscription;
          if (sql.includes("AS seatsUsed")) return { seatsUsed: seatUsage };
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) {
            rateLimitBuckets.push(values[0]);
            return { attempts: attempts[rateLimitReads++] ?? 1 };
          }
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM invitations")) {
            return validInvitation
              ? { id: "invite-1", company_id: "company-1", role: "executor" }
              : null;
          }
          return null;
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
      return statement;
    },
    async batch(statements) {
      batched.push(...statements);
      const results = typeof batchResults === "function" ? batchResults(batchCalls) : batchResults;
      batchCalls += 1;
      return results;
    },
  };
}

function request() {
  return new Request("https://preview.example.test/api/team/accept", {
    method: "POST",
    headers: {
      Cookie: "__Host-ck_session=test-session",
      Origin: "https://preview.example.test",
      "CF-Connecting-IP": "192.0.2.90",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token: "i".repeat(40) }),
  });
}

test("accepting a pending invitation never overwrites an already-active member role", async () => {
  const db = makeDb();
  const response = await acceptInvitation({ request: request(), env: { DB: db } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    message: "Вы присоединились к компании.",
  });

  const membershipSql = db.batched[0].sql;
  const insertValues = db.batched[0].boundValues();
  assert.equal(insertValues.length, 4);
  assert.equal(insertValues[0], USER.id);
  assert.equal(insertValues[1], "invite-1");
  assert.match(membershipSql, /token_hash = \?/);
  assert.match(membershipSql, /email = \? COLLATE NOCASE/);
  assert.equal(insertValues[3], USER.email);
  assert.match(membershipSql, /ON CONFLICT\(company_id, user_id\) DO UPDATE SET/);
  assert.match(membershipSql, /WHERE company_memberships\.is_active = 0/);
  assert.match(membershipSql, /max_active_seats/);
  assert.match(membershipSql, /pending\.id != invitations\.id/);
  assert.match(membershipSql, /pending\.accepted_at IS NULL/);
  assert.match(membershipSql, /company_memberships[\s\S]*is_active = 1/);
  assert.equal(db.rateLimitBuckets.length, 2, "both IP and account limits are recorded");
  assert.notEqual(db.rateLimitBuckets[0], db.rateLimitBuckets[1]);
});

test("invitation acceptance enforces the active seat cap in the membership INSERT itself", async () => {
  const db = makeDb();
  const response = await acceptInvitation({ request: request(), env: { DB: db } });
  assert.equal(response.status, 200);
  const insert = db.batched[0];
  assert.match(insert.sql, /max_active_seats/);
  assert.match(insert.sql, /pending\.id != invitations\.id/);
  assert.match(insert.sql, /pending\.expires_at > unixepoch\(\)/);
  assert.match(insert.sql, /company_memberships[\s\S]*is_active = 1/);
});

test("an invitation is not consumed when membership insertion did not create a membership", async () => {
  const db = makeDb({ batchResults: [{ meta: { changes: 0 } }, { meta: { changes: 0 } }] });
  const response = await acceptInvitation({ request: request(), env: { DB: db } });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invitation_invalid_or_expired" });
  assert.match(db.batched[1].sql, /AND changes\(\) = 1/);
});

test("expired, consumed, or email-mismatched invitations are rejected before membership writes", async () => {
  const db = makeDb({ validInvitation: false });
  const response = await acceptInvitation({ request: request(), env: { DB: db } });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invitation_invalid_or_expired" });
  assert.equal(db.batched.length, 0, "an invalid invitation must not change memberships");
});

test("replaying a consumed invitation token cannot accept it a second time", async () => {
  const db = makeDb({ validInvitation: false });
  const response = await acceptInvitation({ request: request(), env: { DB: db } });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invitation_invalid_or_expired" });
  assert.equal(db.batched.length, 0);
});

test("invitation acceptance is rate limited by source IP before session lookup", async () => {
  const db = makeDb({ attempts: [31] });
  const response = await acceptInvitation({ request: request(), env: { DB: db } });

  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "too_many_requests" });
  assert.equal(db.rateLimitBuckets.length, 1);
  assert.equal(db.batched.length, 0);
});

test("invitation acceptance is rate limited per account across different IP addresses", async () => {
  const db = makeDb({ attempts: [1, 16] });
  const response = await acceptInvitation({ request: request(), env: { DB: db } });

  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "too_many_requests" });
  assert.equal(db.rateLimitBuckets.length, 2);
  assert.equal(db.batched.length, 0);
});

test("invitation acceptance is blocked if reserved and active seats exceed the current plan", async () => {
  const db = makeDb({
    subscription: {
      status: "active", periodEndsAt: 1900000000, trialEndsAt: null,
      cancelAtPeriodEnd: 0, planActive: 1, maxActiveSeats: 2,
    },
    seatUsage: 3,
  });
  const response = await acceptInvitation({ request: request(), env: { DB: db } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "seat_limit_reached", limit: 2 });
  assert.equal(db.batched.length, 0, "membership must not be written when plan seats are exceeded");
});

test("invitation acceptance rejects cross-origin requests before touching the database", async () => {
  let touched = false;
  const db = { prepare() { touched = true; throw new Error("database must not be queried"); } };
  const crossOrigin = new Request("https://preview.example.test/api/team/accept", {
    method: "POST",
    headers: {
      Origin: "https://attacker.example",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token: "i".repeat(40) }),
  });
  const response = await acceptInvitation({ request: crossOrigin, env: { DB: db } });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "invalid_origin" });
  assert.equal(touched, false);
});

test("invitation acceptance rejects requests without an authenticated session", async () => {
  const db = {
    prepare(sql) {
      const statement = {
        bind() { return statement; },
        async first() {
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          if (sql.includes("FROM sessions s")) return null;
          return null;
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
      return statement;
    },
  };
  const response = await acceptInvitation({ request: request(), env: { DB: db } });
  assert.equal(response.status, 401);
});

test("invitation acceptance rejects malformed tokens without querying invitations or writing memberships", async () => {
  let invitationLookup = false;
  const db = {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM invitations")) invitationLookup = true;
          return null;
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
      return statement;
    },
    async batch() { assert.fail("malformed invitation must not write memberships"); },
  };
  const malformed = new Request("https://preview.example.test/api/team/accept", {
    method: "POST",
    headers: {
      Cookie: "__Host-ck_session=test-session",
      Origin: "https://preview.example.test",
      "CF-Connecting-IP": "192.0.2.90",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token: "short" }),
  });
  const response = await acceptInvitation({ request: malformed, env: { DB: db } });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invitation_invalid_or_expired" });
  assert.equal(invitationLookup, false);
});

test("concurrent acceptance of one invitation creates only one membership", async () => {
  const db = makeDb({
    batchResults: (batchIndex) => batchIndex === 0
      ? [{ meta: { changes: 1 } }, { meta: { changes: 1 } }]
      : [{ meta: { changes: 0 } }, { meta: { changes: 0 } }],
  });

  const [first, second] = await Promise.all([
    acceptInvitation({ request: request(), env: { DB: db } }),
    acceptInvitation({ request: request(), env: { DB: db } }),
  ]);

  assert.equal([first.status, second.status].filter(status => status === 200).length, 1);
  assert.equal([first.status, second.status].filter(status => status === 400).length, 1);
  assert.equal(db.batched.length, 4, "both attempts use the guarded atomic write batch");
  assert.match(db.batched[0].sql, /accepted_at IS NULL/);
  assert.match(db.batched[1].sql, /AND changes\(\) = 1/);
  assert.match(db.batched[2].sql, /accepted_at IS NULL/);
  assert.match(db.batched[3].sql, /AND changes\(\) = 1/);
});
