import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as verifyEmail } from "../functions/api/auth/verify.js";

const USER_ID = "user-verify-1";
const INVITATION_ID = "invite-verify-1";

function makeDb({ invitationId = null, validToken = true, batchChanges = [1, 1, 1, 1, 1], rateLimitAttempts = 1 } = {}) {
  const batches = [];
  const writes = [];
  const reads = [];
  return {
    batches,
    writes,
    reads,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        async first() {
          reads.push({ sql, values });
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: rateLimitAttempts };
          if (sql.includes("FROM email_verification_tokens")) {
            return validToken ? { user_id: USER_ID, invitation_id: invitationId } : null;
          }
          return null;
        },
        async run() {
          writes.push({ sql, values });
          return { success: true, meta: { changes: 1 } };
        },
      };
      return statement;
    },
    async batch(statements) {
      batches.push(statements.map((statement) => ({ sql: statement.sql, values: statement.values || [] })));
      const changes = typeof batchChanges === "function"
        ? batchChanges(batches.length - 1)
        : batchChanges;
      return statements.map((_, index) => ({
        success: true,
        meta: { changes: changes[index] ?? 1 },
      }));
    },
  };
}

function request(token = "v".repeat(40)) {
  return new Request("https://preview.example.test/api/auth/verify", {
    method: "POST",
    headers: {
      Origin: "https://preview.example.test",
      "CF-Connecting-IP": "192.0.2.40",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token }),
  });
}

test("owner email verification activates the account and creates a secure session", async () => {
  const db = makeDb();
  const response = await verifyEmail({ request: request(), env: { DB: db } });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    message: "Электронная почта подтверждена.",
  });
  assert.match(response.headers.get("set-cookie"), /^__Host-ck_session=/);
  assert.equal(db.batches[0].length, 2);
  assert.match(db.batches[0][0].sql, /UPDATE users/);
  assert.match(db.batches[0][1].sql, /UPDATE email_verification_tokens/);
  assert.equal(db.writes.filter(write => write.sql.includes("INSERT INTO sessions")).length, 1);
});

test("invited employee verification activates only the linked membership and consumes the invitation", async () => {
  const db = makeDb({ invitationId: INVITATION_ID });
  const response = await verifyEmail({ request: request(), env: { DB: db } });

  assert.equal(response.status, 200);
  assert.equal(db.batches[0].length, 5);
  assert.match(db.batches[0][0].sql, /UPDATE users/);
  assert.match(db.batches[0][1].sql, /UPDATE company_memberships/);
  assert.match(db.batches[0][2].sql, /UPDATE invitations/);
  assert.match(db.batches[0][3].sql, /UPDATE email_verification_tokens/);
  assert.match(db.batches[0][4].sql, /UPDATE email_verification_tokens/);
  assert.equal(db.writes.filter(write => write.sql.includes("INSERT INTO sessions")).length, 1, "a session is created only after verification and invitation acceptance");
});

test("invitation verification is rejected when the invitation cannot be accepted", async () => {
  const db = makeDb({ invitationId: INVITATION_ID, batchChanges: [1, 1, 0, 0, 0] });
  const response = await verifyEmail({ request: request(), env: { DB: db } });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invitation_invalid_or_expired" });
  assert.equal(db.writes.some(write => write.sql.includes("INSERT INTO sessions")), false, "no session is created for a failed invitation");
});

test("unknown or expired verification tokens do not write to the database", async () => {
  const db = makeDb({ validToken: false });
  const response = await verifyEmail({ request: request(), env: { DB: db } });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "verification_link_invalid_or_expired" });
  assert.equal(db.batches.length, 0);
  assert.equal(db.writes.some(write => write.sql.includes("INSERT INTO sessions")), false);
});

test("replaying an already-consumed owner verification token cannot create another session", async () => {
  const db = makeDb({ batchChanges: [0, 0] });
  const response = await verifyEmail({ request: request(), env: { DB: db } });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "verification_link_invalid_or_expired" });
  assert.equal(db.writes.filter(write => write.sql.includes("INSERT INTO sessions")).length, 0);
});

test("public email verification is rate limited before token lookup", async () => {
  const db = makeDb({ rateLimitAttempts: 31 });
  const response = await verifyEmail({ request: request(), env: { DB: db } });

  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "too_many_requests" });
  assert.equal(db.reads.some(read => read.sql.includes("FROM email_verification_tokens")), false);
  assert.equal(db.batches.length, 0);
  assert.equal(db.writes.some(write => write.sql.includes("INSERT INTO sessions")), false);
});

test("concurrent verification attempts create at most one session", async () => {
  const db = makeDb({
    batchChanges: (batchIndex) => batchIndex === 0 ? [1, 1] : [0, 0],
  });
  const [first, second] = await Promise.all([
    verifyEmail({ request: request(), env: { DB: db } }),
    verifyEmail({ request: request(), env: { DB: db } }),
  ]);

  const responses = await Promise.all([first.json(), second.json()]);
  assert.equal([first.status, second.status].filter(status => status === 200).length, 1);
  assert.equal([first.status, second.status].filter(status => status === 400).length, 1);
  assert.equal(responses.filter(body => body.ok === true).length, 1);
  assert.equal(
    db.writes.filter(write => write.sql.includes("INSERT INTO sessions")).length,
    1,
    "only the request that atomically consumes the token may create a session",
  );
});
