import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as requestPasswordReset } from "../functions/api/auth/request-password-reset.js";

function makeDb({ user = { id: "user-1", email: "person@example.test" } } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; statement.values = values; return statement; },
        async first() {
          calls.push({ kind: "first", sql, values });
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          if (sql.includes("FROM users WHERE email")) return user;
          return null;
        },
        async run() {
          calls.push({ kind: "run", sql, values });
          return { success: true, meta: { changes: 1 } };
        },
      };
      return statement;
    },
    async batch(statements) {
      calls.push({ kind: "batch", statements: statements.map(s => ({ sql: s.sql, values: s.values })) });
      return [{ success: true }, { success: true }];
    },
  };
}

function request(email = "person@example.test") {
  return new Request("https://preview.example.test/api/auth/request-password-reset", {
    method: "POST",
    headers: {
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "192.0.2.44",
    },
    body: JSON.stringify({ email }),
  });
}

const env = {
  RESEND_API_KEY: "test-key",
  EMAIL_FROM: "auth@example.test",
  APP_ORIGIN: "https://preview.example.test",
};

test("password reset request invalidates old tokens and creates a hashed short-lived token", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  let emailPayload;
  globalThis.fetch = async (_url, options) => {
    assert.ok(options.signal instanceof AbortSignal, "email delivery must have a bounded timeout");
    emailPayload = JSON.parse(options.body);
    return new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
  };
  try {
    const response = await requestPasswordReset({ request: request(), env: { ...env, DB: db } });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).ok, true);
    const limitBuckets = db.calls.filter(call => call.kind === "run" && call.sql.includes("INSERT INTO auth_rate_limits"));
    assert.equal(limitBuckets.length, 2, "IP and normalized email buckets must both be recorded");
    assert.notEqual(limitBuckets[0].values[0], limitBuckets[1].values[0]);
    const cleanupWrites = db.calls.filter(call => call.kind === "run" && call.sql.includes("DELETE FROM auth_rate_limits"));
    assert.equal(cleanupWrites.length, 1, "expired buckets are pruned once per request");
    const batch = db.calls.find(call => call.kind === "batch").statements;
    assert.match(batch[0].sql, /UPDATE password_reset_tokens SET used_at/);
    assert.match(batch[1].sql, /INSERT INTO password_reset_tokens/);
    assert.equal(batch[1].values[1], "user-1");
    assert.ok(batch[1].values[0].length === 64, "only the SHA-256 token hash is stored");
    assert.ok(batch[1].values[2] >= Math.floor(Date.now() / 1000) + 1790);
    assert.ok(batch[1].values[2] <= Math.floor(Date.now() / 1000) + 1800);
    assert.match(emailPayload.html, /reset_password=/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("password reset request returns the same public response when the account does not exist", async () => {
  const db = makeDb({ user: null });
  const response = await requestPasswordReset({ request: request("missing@example.test"), env: { ...env, DB: db } });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    ok: true,
    message: "Если аккаунт с таким адресом существует, письмо для восстановления будет отправлено.",
  });
  assert.equal(db.calls.some(call => call.kind === "batch"), false);
});

test("password reset email delivery failure invalidates the unsent token", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("provider error", { status: 500 });
  try {
    const response = await requestPasswordReset({ request: request(), env: { ...env, DB: db } });
    assert.equal(response.status, 202);
    const invalidation = db.calls.find(call =>
      call.kind === "run" && call.sql.includes("UPDATE password_reset_tokens SET used_at")
    );
    assert.ok(invalidation);
    assert.equal(invalidation.values.length, 1);
    assert.equal(invalidation.values[0].length, 64);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
