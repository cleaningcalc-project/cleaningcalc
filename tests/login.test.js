import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as login } from "../functions/api/auth/login.js";
import { hashPassword } from "../functions/api/_lib/auth.js";

function makeDb({ user, attempts = 1, upgradeChanges = 1, currentPasswordHash = null, sessionChanges = 1 } = {}) {
  const writes = [];
  return {
    writes,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts };
          if (sql.includes("SELECT id, password_hash, email_verified_at FROM users")) return user || null;
          if (sql.includes("SELECT password_hash FROM users")) return currentPasswordHash ? { password_hash: currentPasswordHash } : null;
          return null;
        },
        async run() { writes.push({ sql, values }); return { success: true, meta: { changes: sql.includes("UPDATE users SET password_hash") ? upgradeChanges : sql.includes("INSERT INTO sessions") ? sessionChanges : 1 } }; },
      };
      return statement;
    },
  };
}

function request({ email = "owner@example.test", password = "a-secure-test-password-2026", origin = "https://preview.example.test" } = {}) {
  const headers = {
    "Content-Type": "application/json",
    "CF-Connecting-IP": "192.0.2.40",
  };
  if (origin) headers.Origin = origin;
  return new Request("https://preview.example.test/api/auth/login", {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password }),
  });
}

test("verified user can log in with the current Preview PBKDF2 hash and gets a secure session", async () => {
  const password = "a-secure-test-password-2026";
  const db = makeDb({
    user: { id: "user-1", password_hash: await hashPassword(password), email_verified_at: 1700000000 },
  });
  const response = await login({ request: request({ password }), env: { DB: db } });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, message: "Вход выполнен." });
  const cookie = response.headers.get("set-cookie");
  assert.match(cookie, /^__Host-ck_session=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  const sessionWrites = db.writes.filter((write) => write.sql.includes("INSERT INTO sessions"));
  assert.equal(sessionWrites.length, 1);
  assert.match(sessionWrites[0].sql, /INSERT INTO sessions/);
});

test("wrong password is rejected and no session is created", async () => {
  const db = makeDb({
    user: { id: "user-1", password_hash: await hashPassword("different-password-2026"), email_verified_at: 1700000000 },
  });
  const response = await login({ request: request(), env: { DB: db } });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_credentials" });
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(db.writes.filter((write) => write.sql.includes("INSERT INTO sessions")).length, 0);
});

test("unverified account cannot create a session", async () => {
  const db = makeDb({
    user: { id: "user-1", password_hash: await hashPassword("a-secure-test-password-2026"), email_verified_at: null },
  });
  const response = await login({ request: request(), env: { DB: db } });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "email_not_verified" });
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(db.writes.filter((write) => write.sql.includes("INSERT INTO sessions")).length, 0);
});

test("login requests without a same-origin header are rejected", async () => {
  const db = makeDb({
    user: { id: "user-1", password_hash: await hashPassword("a-secure-test-password-2026"), email_verified_at: 1700000000 },
  });
  const response = await login({ request: request({ origin: null }), env: { DB: db } });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "invalid_origin" });
  assert.equal(db.writes.filter((write) => write.sql.includes("INSERT INTO sessions")).length, 0);
});

test("login is rate-limited before password verification", async () => {
  const db = makeDb({
    attempts: 11,
    user: { id: "user-1", password_hash: "not-used", email_verified_at: 1700000000 },
  });
  const response = await login({ request: request(), env: { DB: db } });

  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "too_many_requests" });
  assert.equal(db.writes.filter((write) => write.sql.includes("INSERT INTO sessions")).length, 0);
});

test("legacy unsupported PBKDF2 hashes cannot authenticate", async () => {
  const db = makeDb({
    user: { id: "user-1", password_hash: "pbkdf2-sha256$310000$c2FsdA$ZGlnaWVzdA", email_verified_at: 1700000000 },
  });
  const response = await login({ request: request(), env: { DB: db } });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_credentials" });
  assert.equal(db.writes.filter((write) => write.sql.includes("INSERT INTO sessions")).length, 0);
});


test("login applies an account-scoped rate limit independent of the source IP", async () => {
  const db = makeDb({
    attempts: 1,
    user: { id: "user-1", password_hash: "not-used", email_verified_at: 1700000000 },
  });
  const response = await login({ request: request(), env: { DB: db } });
  assert.equal(response.status, 401);
  const accountBucket = db.writes.filter((write) => write.sql.includes("INSERT INTO auth_rate_limits"));
  assert.equal(accountBucket.length, 2, "one IP bucket and one account bucket must be recorded");
  assert.notEqual(accountBucket[0].values[0], accountBucket[1].values[0]);
  const cleanupWrites = db.writes.filter((write) => write.sql.includes("DELETE FROM auth_rate_limits"));
  assert.equal(cleanupWrites.length, 1, "expired buckets are pruned once per request during the IP limit check");
  assert.ok(cleanupWrites.every((write) => Number.isInteger(write.values[0])));
});


test("malformed password hash encodings are rejected safely", async () => {
  const malformed = [
    null,
    "pbkdf2-sha256$100000$short$short",
    "pbkdf2-sha256$100000$c2FsdA$" + "A".repeat(43),
    "pbkdf2-sha256$100000$" + "A".repeat(22) + "$" + "A".repeat(43) + "$extra",
    "pbkdf2-sha256$0100000$" + "A".repeat(22) + "$" + "A".repeat(43),
    "pbkdf2-sha256$100000$" + "A".repeat(21) + "$" + "A".repeat(43),
    "pbkdf2-sha256$100000$" + "A".repeat(22) + "$" + "A".repeat(42) + "!",
  ];
  for (const passwordHash of malformed) {
    const db = makeDb({
      user: { id: "user-1", password_hash: passwordHash, email_verified_at: 1700000000 },
    });
    const response = await login({ request: request(), env: { DB: db } });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "invalid_credentials" });
    assert.equal(db.writes.filter((write) => write.sql.includes("INSERT INTO sessions")).length, 0);
  }
});


test("verified login ignores an unsupported 600,000-iteration override and keeps the compatible hash", async () => {
  const password = "a-secure-test-password-2026";
  const legacyHash = await hashPassword(password);
  const db = makeDb({ user: { id: "user-1", password_hash: legacyHash, email_verified_at: 1700000000 } });
  const response = await login({ request: request({ password }), env: { DB: db, PASSWORD_HASH_ITERATIONS: "600000" } });
  assert.equal(response.status, 200);
  assert.equal(db.writes.some((write) => write.sql.includes("UPDATE users SET password_hash")), false);
  const session = db.writes.find((write) => write.sql.includes("INSERT INTO sessions"));
  assert.ok(session);
  assert.equal(session.values[3], legacyHash);
});

test("Node runtime upgrades a verified legacy password hash before issuing a session", async () => {
  const password = "a-secure-test-password-2026";
  const legacyHash = await hashPassword(password, 100000);
  const db = makeDb({ user: { id: "user-1", password_hash: legacyHash, email_verified_at: 1700000000 } });
  const response = await login({ request: request({ password }), env: { DB: db, NODE_RUNTIME: "1" } });

  assert.equal(response.status, 200);
  const upgrade = db.writes.find(write => write.sql.includes("UPDATE users SET password_hash"));
  assert.ok(upgrade, "legacy hash must be upgraded on successful Node login");
  assert.equal(upgrade.values[0].split("$")[1], "600000");
  assert.equal(upgrade.values[2], legacyHash, "upgrade must compare-and-swap the old hash");
  const session = db.writes.find(write => write.sql.includes("INSERT INTO sessions"));
  assert.ok(session);
  assert.equal(session.values[3], upgrade.values[0], "session must bind to the upgraded hash");
});

test("legacy password hash is not upgraded while the stronger factor is disabled", async () => {
  const password = "a-secure-test-password-2026";
  const db = makeDb({ user: { id: "user-1", password_hash: await hashPassword(password), email_verified_at: 1700000000 } });
  const response = await login({ request: request({ password }), env: { DB: db } });
  assert.equal(response.status, 200);
  assert.equal(db.writes.some((write) => write.sql.includes("UPDATE users SET password_hash")), false);
});

test("failed login never upgrades a legacy password hash", async () => {
  const db = makeDb({ user: { id: "user-1", password_hash: await hashPassword("different-password-2026"), email_verified_at: 1700000000 } });
  const response = await login({ request: request(), env: { DB: db, PASSWORD_HASH_ITERATIONS: "600000" } });
  assert.equal(response.status, 401);
  assert.equal(db.writes.some((write) => write.sql.includes("UPDATE users SET password_hash")), false);
});

test("unverified account does not trigger a password hash upgrade", async () => {
  const password = "a-secure-test-password-2026";
  const db = makeDb({ user: { id: "user-1", password_hash: await hashPassword(password), email_verified_at: null } });
  const response = await login({ request: request({ password }), env: { DB: db, PASSWORD_HASH_ITERATIONS: "600000" } });
  assert.equal(response.status, 403);
  assert.equal(db.writes.some((write) => write.sql.includes("UPDATE users SET password_hash")), false);
});




test("password reset immediately before conditional session insert prevents stale login", async () => {
  const password = "a-secure-test-password-2026";
  const db = makeDb({
    user: { id: "user-1", password_hash: await hashPassword(password), email_verified_at: 1700000000 },
    sessionChanges: 0,
  });
  const response = await login({ request: request({ password }), env: { DB: db } });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_credentials" });
  assert.equal(response.headers.get("set-cookie"), null);
  const conditionalInsert = db.writes.find((write) => write.sql.includes("INSERT INTO sessions"));
  assert.ok(conditionalInsert);
  assert.match(conditionalInsert.sql, /SELECT \?, id, \?/);
  assert.match(conditionalInsert.sql, /password_hash = \?/);
});
