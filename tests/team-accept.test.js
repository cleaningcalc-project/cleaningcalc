import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as acceptInvitation } from "../functions/api/team/accept.js";

const USER = { id: "user-1", email: "worker@example.test", full_name: "Worker" };

function makeDb({ validInvitation = true, invitationState = "pending" } = {}) {
  const batched = [];
  return {
    batched,
    prepare(sql) {
      const statement = {
        sql,
        bind(...args) { return statement; },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM invitations")) {
            return validInvitation
              ? {
                  id: "invite-1",
                  company_id: "company-1",
                  role: "executor",
                  accepted_at: invitationState === "accepted" ? 1234567890 : null,
                }
              : null;
          }
          return null;
        },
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


test("replaying an invitation already accepted by email verification succeeds without another membership write", async () => {
  const db = makeDb({ invitationState: "accepted" });
  const response = await acceptInvitation({ request: request(), env: { DB: db } });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    message: "Вы уже присоединились к компании.",
  });
  assert.equal(db.batched.length, 0, "an already accepted invitation must not be written again");
});
