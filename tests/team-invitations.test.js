import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as invite } from "../functions/api/team/invitations.js";

function makeDb({ actorRole = "owner", existingMember = null, pendingInvitation = null, raceAtInsert = false, company = { name: 'Clean <Team> "A"' }, failInsert = false, subscription = null, seatUsage = 0 } = {}) {
  const writes = [];
  const rateLimitBuckets = [];
  let pendingLookups = 0;
  let seatUsageReads = 0;
  return {
    writes,
    rateLimitBuckets,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("FROM company_subscriptions s")) return subscription;
          if (sql.includes("AS seatsUsed")) {
            const value = Array.isArray(seatUsage)
              ? seatUsage[Math.min(seatUsageReads++, seatUsage.length - 1)]
              : seatUsage;
            return { seatsUsed: value };
          }
          if (sql.includes("FROM sessions s")) {
            return { id: "owner-1", email: "owner@example.test", full_name: "Owner" };
          }
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          if (sql.includes("FROM company_memberships") && sql.includes("is_active = 1")) {
            return { role: actorRole };
          }
          if (sql.includes("JOIN users")) return existingMember;
          if (sql.includes("FROM invitations") && sql.includes("accepted_at IS NULL")) {
            pendingLookups += 1;
            if (raceAtInsert && pendingLookups > 1) return { id: "invite-raced" };
            return pendingInvitation;
          }
          if (sql.includes("SELECT name FROM companies")) return company;
          return null;
        },
        async run() {
          writes.push({ sql, values });
          if (sql.includes("INSERT INTO auth_rate_limits")) rateLimitBuckets.push(values[0]);
          if (failInsert && sql.includes("INSERT INTO invitations")) throw new Error("duplicate");
          if (raceAtInsert && sql.includes("INSERT INTO invitations")) return { success: true, meta: { changes: 0 } };
          return { success: true, meta: { changes: 1 } };
        },
      };
      return statement;
    },
  };
}

function request({ email = "staff@example.test", role = "manager", companyId = "company-1" } = {}) {
  return new Request("https://preview.example.test/api/team/invitations", {
    method: "POST",
    headers: {
      Cookie: "__Host-ck_session=test-session",
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "192.0.2.50",
    },
    body: JSON.stringify({ companyId, email, role }),
  });
}

test("owner can invite an employee and email contains a safely escaped company name", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal, "invitation email delivery must have a bounded timeout");
    sent = { url: String(url), body: JSON.parse(options.body), authorization: options.headers.authorization };
    return new Response(JSON.stringify({ id: "email-id" }), { status: 200 });
  };
  try {
    const response = await invite({
      request: request(),
      env: {
        DB: db,
        RESEND_API_KEY: "test-key",
        EMAIL_FROM: "test@example.test",
        APP_ORIGIN: "https://preview.example.test",
      },
    });
    assert.equal(response.status, 201);
    assert.equal(db.rateLimitBuckets.length, 2, "invitation creation must have both IP and actor-account limits");
    assert.notEqual(db.rateLimitBuckets[0], db.rateLimitBuckets[1]);
    assert.equal(sent.url, "https://api.resend.com/emails");
    assert.deepEqual(sent.body.to, ["staff@example.test"]);
    assert.equal(sent.authorization, "Bearer test-key");
    assert.match(sent.body.html, /Clean &lt;Team&gt; &quot;A&quot;/);
    assert.doesNotMatch(sent.body.html, /Clean <Team>/);
    assert.match(sent.body.html, /7 дней/);
    const insert = db.writes.find((entry) => entry.sql.includes("INSERT INTO invitations"));
    assert.ok(insert);
    assert.equal(insert.values[1], "company-1");
    assert.equal(insert.values[2], "staff@example.test");
    assert.equal(insert.values[3], "manager");
    assert.ok(insert.sql.includes("actor_m.is_active = 1"));
    assert.ok(insert.sql.includes("actor_m.role IN"));
    assert.deepEqual(insert.values.slice(-3), ["company-1", "owner-1", "manager"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("administrator cannot invite another administrator", async () => {
  const db = makeDb({ actorRole: "administrator" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("email must not be sent"); };
  try {
    const response = await invite({
      request: request({ role: "administrator" }),
      env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" },
    });
    assert.equal(response.status, 403);
    assert.equal(db.writes.filter((entry) => entry.sql.includes("INSERT INTO invitations")).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("active company member cannot be invited again", async () => {
  const db = makeDb({ existingMember: { is_active: 1 } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("email must not be sent"); };
  try {
    const response = await invite({
      request: request(),
      env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" },
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "already_a_member" });
    assert.equal(db.writes.filter((entry) => entry.sql.includes("INSERT INTO invitations")).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("failed invitation email delivery removes the pending invitation", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("provider unavailable", { status: 503 });
  try {
    const response = await invite({
      request: request(),
      env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" },
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "invitation_email_failed" });
    assert.ok(db.writes.some((entry) => entry.sql.includes("INSERT INTO invitations")));
    assert.ok(db.writes.some((entry) => entry.sql.includes("DELETE FROM invitations WHERE id = ?")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("an email with an active pending invitation cannot receive duplicate invitations", async () => {
  const db = makeDb({ pendingInvitation: { id: "invite-existing" } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("duplicate invitation must not send email"); };
  try {
    const response = await invite({
      request: request(),
      env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" },
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "invitation_already_pending" });
    assert.equal(db.writes.filter((entry) => entry.sql.includes("INSERT INTO invitations")).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("atomic invitation insert rejects a duplicate created after the pre-check", async () => {
  const db = makeDb({ raceAtInsert: true });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("no email should be sent for a raced duplicate"); };
  try {
    const response = await invite({
      request: request(),
      env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" },
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "invitation_already_pending" });
    const insert = db.writes.find((entry) => entry.sql.includes("INSERT INTO invitations"));
    assert.ok(insert);
    assert.match(insert.sql, /WHERE NOT EXISTS/);
    assert.deepEqual(insert.values.slice(7, 9), ["company-1", "staff@example.test"]);
    assert.deepEqual(insert.values.slice(9), ["company-1", "company-1", "company-1", "company-1", "company-1", "company-1", "company-1", "company-1", "owner-1", "manager"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("invitation is blocked when the subscription has no free employee seats", async () => {
  const db = makeDb({
    subscription: {
      status: "active", periodEndsAt: 1900000000, trialEndsAt: null,
      cancelAtPeriodEnd: 0, planActive: 1, maxActiveSeats: 5,
    },
    seatUsage: 5,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("email must not be sent"); };
  try {
    const response = await invite({
      request: request(),
      env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" },
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "seat_limit_reached", limit: 5 });
    assert.equal(db.writes.filter((entry) => entry.sql.includes("INSERT INTO invitations")).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a raced invitation failure reports seat exhaustion instead of a duplicate", async () => {
  const db = makeDb({
    raceAtInsert: true,
    subscription: {
      status: "active", periodEndsAt: 1900000000, trialEndsAt: null,
      cancelAtPeriodEnd: 0, planActive: 1, maxActiveSeats: 5,
    },
    seatUsage: [4, 5],
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("email must not be sent"); };
  try {
    const response = await invite({
      request: request(),
      env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" },
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "seat_limit_reached", limit: 5 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("invitation insert atomically rechecks the seat cap to prevent concurrent overbooking", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  let mailSent = false;
  globalThis.fetch = async () => { mailSent = true; return new Response("{}", { status: 200 }); };
  try {
    const response = await invite({
      request: request(),
      env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" },
    });
    assert.equal(response.status, 201);
    const insert = db.writes.find((entry) => entry.sql.includes("INSERT INTO invitations"));
    assert.match(insert.sql, /max_active_seats/);
    assert.match(insert.sql, /company_memberships/);
    assert.match(insert.sql, /accepted_at IS NULL/);
    assert.equal(mailSent, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

