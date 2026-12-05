import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as acceptInvitation } from "../functions/api/team/accept.js";

const USER = { id: "user-1", email: "worker@example.test", full_name: "Worker" };

function makeDb() {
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
            return { id: "invite-1", company_id: "company-1", role: "executor" };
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
