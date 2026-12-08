import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as verifyEmail } from "../functions/api/auth/verify.js";

function makeDb({ record = { user_id: "user-1", invitation_id: null }, batchChanges = [1, 1] } = {}) {
  const batches = [];
  const writes = [];
  return {
    batches,
    writes,
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { statement.values = values; return statement; },
        async first() {
          if (sql.includes("FROM email_verification_tokens")) return record;
          return null;
        },
        async run() {
          writes.push({ sql, values: statement.values });
          return { success: true, meta: { changes: 1 } };
        },
      };
      return statement;
    },
    async batch(statements) {
      batches.push(statements.map(statement => ({ sql: statement.sql, values: statement.values })));
      return batchChanges.map(changes => ({ success: true, meta: { changes } }));
    },
  };
}

function request(token = "v".repeat(40), origin = "https://preview.example.test") {
  return new Request("https://preview.example.test/api/auth/verify", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token }),
  });
}

test("valid standalone verification confirms the user and creates a secure session", async () => {
  const db = makeDb();
  const response = await verifyEmail({ request: request(), env: { DB: db } });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    message: "Электронная почта подтверждена.",
  });
  assert.match(response.headers.get("set-cookie"), /^__Host-ck_session=/);
  assert.match(response.headers.get("set-cookie"), /HttpOnly/);
  assert.match(response.headers.get("set-cookie"), /Secure/);
  assert.equal(db.batches.length, 1);
  assert.match(db.batches[0][0].sql, /UPDATE users/);
  assert.match(db.batches[0][1].sql, /UPDATE email_verification_tokens/);
  assert.equal(db.writes.length, 1);
  assert.match(db.writes[0].sql, /INSERT INTO sessions/);
});

test("invalid or expired verification tokens cannot change account state or create a session", async () => {
  const db = makeDb({ record: null });
  const response = await verifyEmail({ request: request(), env: { DB: db } });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "verification_link_invalid_or_expired" });
  assert.equal(db.batches.length, 0);
  assert.equal(db.writes.length, 0);
});

test("invitation verification activates only the invited company membership and consumes the invitation", async () => {
  const db = makeDb({
    record: { user_id: "user-1", invitation_id: "invite-1" },
    batchChanges: [1, 1, 1, 1, 1],
  });
  const response = await verifyEmail({ request: request(), env: { DB: db } });

  assert.equal(response.status, 200);
  assert.equal(db.batches.length, 1);
  const statements = db.batches[0];
  assert.equal(statements.length, 5);
  assert.match(statements[0].sql, /UPDATE users/);
  assert.match(statements[0].sql, /email_verified_at IS NULL/);
  assert.match(statements[1].sql, /UPDATE company_memberships/);
  assert.match(statements[1].sql, /is_active = 1/);
  assert.match(statements[1].sql, /company_id = \(/);
  assert.match(statements[2].sql, /UPDATE invitations/);
  assert.match(statements[2].sql, /accepted_at = unixepoch\(\)/);
  assert.match(statements[3].sql, /UPDATE email_verification_tokens/);
  assert.match(statements[4].sql, /WHERE user_id = \? AND used_at IS NULL/);
  assert.equal(db.writes.length, 1);
  assert.match(db.writes[0].sql, /INSERT INTO sessions/);
});

test("an invitation that cannot be accepted does not create a session", async () => {
  const db = makeDb({
    record: { user_id: "user-1", invitation_id: "invite-expired" },
    batchChanges: [0, 0, 0, 0, 0],
  });
  const response = await verifyEmail({ request: request(), env: { DB: db } });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invitation_invalid_or_expired" });
  assert.equal(db.writes.length, 0);
});

test("verification rejects cross-origin requests", async () => {
  const db = makeDb();
  const response = await verifyEmail({
    request: request("v".repeat(40), "https://attacker.example"),
    env: { DB: db },
  });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "invalid_origin" });
  assert.equal(db.batches.length, 0);
});
