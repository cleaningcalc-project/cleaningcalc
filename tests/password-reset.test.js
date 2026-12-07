import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as resetPassword } from "../functions/api/auth/reset-password.js";

function resetDb(changes = 1) {
  const statements = [];
  return {
    statements,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          return null;
        },
        async run() { statements.push({ sql, values }); return { success: true }; },
      };
      return statement;
    },
    async batch(batch) {
      statements.push(...batch);
      return [{ meta: { changes } }, { meta: { changes } }, { meta: { changes } }, { meta: { changes } }];
    },
  };
}

function request(body) {
  return new Request("https://preview.example.test/api/auth/reset-password", {
    method: "POST",
    headers: {
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "192.0.2.20",
    },
    body: JSON.stringify(body),
  });
}

test("password reset updates the password and revokes existing sessions", async () => {
  const db = resetDb(1);
  const response = await resetPassword({
    request: request({ token: "a".repeat(40), password: "a-very-long-test-password" }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
  assert.equal(db.statements.length, 6, "rate-limit cleanup plus the four atomic reset statements must be recorded");
});

test("password reset rejects an expired or already-used token", async () => {
  const response = await resetPassword({
    request: request({ token: "b".repeat(40), password: "a-very-long-test-password" }),
    env: { DB: resetDb(0) },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "reset_link_invalid_or_expired" });
});

test("password reset enforces the minimum password length", async () => {
  const response = await resetPassword({
    request: request({ token: "c".repeat(40), password: "short" }),
    env: { DB: resetDb() },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "password_must_be_12_to_128_characters" });
});


test("replaying an old reset token cannot revoke sessions or invalidate tokens again", async () => {
  const db = resetDb(0);
  const response = await resetPassword({
    request: request({ token: "d".repeat(40), password: "a-different-long-password" }),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  const revokeSql = db.statements.find((statement) => statement.sql.includes("UPDATE sessions SET revoked_at"))?.sql;
  const invalidateSql = db.statements.find((statement) => statement.sql.includes("UPDATE password_reset_tokens SET used_at") && statement.sql.includes("user_id ="))?.sql;
  assert.match(revokeSql, /expires_at > unixepoch\(\)/);
  assert.match(revokeSql, /users\.password_hash = \?/);
  assert.match(invalidateSql, /users\.password_hash = \?/);
});
