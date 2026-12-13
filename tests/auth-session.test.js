import assert from "node:assert/strict";
import { test } from "node:test";
import { createSession, getSession, revokeSession, sha256 } from "../functions/api/_lib/auth.js";

function makeDb({ session = null } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        async first() { calls.push({ type: "first", sql, values }); return session; },
        async run() { calls.push({ type: "run", sql, values }); return { success: true, meta: { changes: 1 } }; }
      };
      return statement;
    }
  };
}

function requestWithCookie(token) {
  return new Request("https://preview.example.test/api/auth/me", {
    headers: { Cookie: `__Host-ck_session=${token}` }
  });
}

test("new sessions store only a SHA-256 token digest and a bounded expiry", async () => {
  const db = makeDb();
  const before = Math.floor(Date.now() / 1000);
  const token = await createSession(db, "user-session-1");
  const after = Math.floor(Date.now() / 1000);
  const insert = db.calls.find(call => call.type === "run");
  assert.ok(token.length >= 40);
  assert.match(insert.sql, /INSERT INTO sessions \(token_hash, user_id, expires_at\)/);
  assert.equal(insert.values[0], await sha256(token));
  assert.notEqual(insert.values[0], token);
  assert.equal(insert.values[1], "user-session-1");
  assert.ok(insert.values[2] >= before + 60 * 60 * 24 * 29);
  assert.ok(insert.values[2] <= after + 60 * 60 * 24 * 30);
});

test("session lookup requires unexpired, non-revoked sessions and verified users", async () => {
  const db = makeDb({ session: { id: "user-session-2", email: "verified@example.test", full_name: "Verified User" } });
  const token = "s".repeat(43);
  const user = await getSession(requestWithCookie(token), db);
  assert.equal(user.id, "user-session-2");
  const lookup = db.calls[0];
  assert.equal(lookup.values[0], await sha256(token));
  assert.match(lookup.sql, /s\.expires_at > unixepoch\(\)/);
  assert.match(lookup.sql, /s\.revoked_at IS NULL/);
  assert.match(lookup.sql, /u\.email_verified_at IS NOT NULL/);
});

test("session lookup rejects a missing cookie and logout revokes only the matching session", async () => {
  const db = makeDb();
  assert.equal(await getSession(new Request("https://preview.example.test/api/auth/me"), db), null);
  assert.equal(db.calls.length, 0);
  const token = "logout-session-token";
  await revokeSession(requestWithCookie(token), db);
  const revoke = db.calls.find(call => call.type === "run");
  assert.match(revoke.sql, /UPDATE sessions SET revoked_at = unixepoch\(\)/);
  assert.match(revoke.sql, /revoked_at IS NULL/);
  assert.equal(revoke.values[0], await sha256(token));
});
