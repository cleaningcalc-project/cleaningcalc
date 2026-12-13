import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as acceptInvitation } from "../functions/api/team/accept.js";

const USER = { id: "user-1", email: "worker@example.test", full_name: "Worker" };

function makeDb({ validInvitation = true } = {}) {
  const batched = [];
  return {
    batched,
    prepare(sql) {
      const statement = {
        sql,
        bind(...args) { return statement; },
        async first() {
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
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
      return [{ meta: { changes: 0 } }, { meta: { changes: 1 } }];
    },
  };
}

function request() {
  return new Request("https://preview.example.test/api/team/accept", {
    method: "POST",
    headers: {
      Cookie: "__Host-ck_session=test-session",
      Origin: "https://preview.example.test",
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
  assert.match(membershipSql, /ON CONFLICT\(company_id, user_id\) DO UPDATE SET/);
  assert.match(membershipSql, /WHERE company_memberships\.is_active = 0/);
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
