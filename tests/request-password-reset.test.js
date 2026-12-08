import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestPost as requestPasswordReset } from "../functions/api/auth/request-password-reset.js";

function makeDb({ user = { id: "user-1", email: "person@example.test" } } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) { values = args; return stmt; },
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
      return stmt;
    },
    async batch(statements) {
      calls.push({ kind: "batch", statements: statements.map(stmt => ({ sql: stmt.sql, values: stmt.values })) });
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
}

function request(email = " Person@Example.Test ") {
  return new Request("https://preview.example.test/api/auth/request-password-reset", {
    method: "POST",
    headers: {
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "192.0.2.77",
    },
    body: JSON.stringify({ email }),
  });
}

const env = {
  RESEND_API_KEY: "test-key",
  EMAIL_FROM: "auth@example.test",
  APP_ORIGIN: "https://preview.example.test",
};

test("password reset response does not reveal whether an account exists", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
  try {
    const existing = await requestPasswordReset({ request: request(), env: { ...env, DB: makeDb() } });
    const missing = await requestPasswordReset({ request: request(), env: { ...env, DB: makeDb({ user: null }) } });
    assert.equal(existing.status, 202);
    assert.equal(missing.status, 202);
    assert.deepEqual(await existing.json(), await missing.json());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("password reset applies IP and normalized-account rate limits", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
  try {
    const db = makeDb();
    const response = await requestPasswordReset({ request: request(), env: { ...env, DB: db } });
    assert.equal(response.status, 202);
    const buckets = db.calls.filter(call => call.kind === "run" && call.sql.includes("INSERT INTO auth_rate_limits"));
    assert.equal(buckets.length, 2);
    assert.notEqual(buckets[0].values[0], buckets[1].values[0]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("failed password reset email delivery invalidates the newly generated token", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("provider unavailable", { status: 503 });
  try {
    const db = makeDb();
    const response = await requestPasswordReset({ request: request(), env: { ...env, DB: db } });
    assert.equal(response.status, 202);
    assert.ok(db.calls.some(call => call.kind === "batch" &&
      call.statements.some(statement => statement.sql.includes("INSERT INTO password_reset_tokens"))));
    assert.ok(db.calls.some(call => call.kind === "run" &&
      call.sql.includes("UPDATE password_reset_tokens SET used_at") &&
      call.sql.includes("token_hash = ?")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("password reset request rejects cross-origin requests", async () => {
  const db = makeDb();
  const req = new Request("https://preview.example.test/api/auth/request-password-reset", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.77" },
    body: JSON.stringify({ email: "person@example.test" }),
  });
  const response = await requestPasswordReset({ request: req, env: { ...env, DB: db } });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "invalid_origin" });
  assert.equal(db.calls.some(call => call.kind === "batch"), false);
});
