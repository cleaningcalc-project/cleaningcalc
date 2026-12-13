import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as login } from "../functions/api/auth/login.js";
import { hashPassword } from "../functions/api/_lib/auth.js";

async function legacyHash(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  const encode = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
  return `pbkdf2-sha256$100000${encode(salt)}${encode(new Uint8Array(bits))}`;
}

function makeDb({ user, attempts = 1 } = {}) {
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
          return null;
        },
        async run() { writes.push({ sql, values }); return { success: true, meta: { changes: 1 } }; },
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

test("successful login transparently upgrades a legacy password hash", async () => {
  const password = "legacy-password-for-login-upgrade";
  const oldHash = await legacyHash(password);
  const db = makeDb({ user: { id: "user-legacy", password_hash: oldHash, email_verified_at: 1700000000 } });
  const response = await login({ request: request({ password }), env: { DB: db } });
  assert.equal(response.status, 200);
  const upgrade = db.writes.find((write) => write.sql.includes("UPDATE users SET password_hash")) ;
  assert.ok(upgrade, "legacy hash must be replaced after successful verification");
  assert.equal(upgrade.values[1], "user-legacy");
  assert.equal(upgrade.values[2], oldHash);
  assert.match(upgrade.values[0], /^pbkdf2-sha256\$600000\$/);
  assert.equal(db.writes.filter((write) => write.sql.includes("INSERT INTO sessions")).length, 1);
});
