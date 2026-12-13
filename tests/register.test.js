import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestPost as register } from "../functions/api/auth/register.js";

function makeDb({ existingUser = null, batchError = null } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      const statement = {
        sql,
        bind(...values) { statement.values = values; return statement; },
        async first() {
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          if (sql.includes("SELECT id FROM users")) return existingUser;
          return null;
        },
        async run() { return { meta: { changes: 1 } }; }
      };
      return statement;
    },
    async batch() {
      if (batchError) throw batchError;
      return [];
    }
  };
}

function request() {
  return new Request("https://preview.example.test/api/auth/register", {
    method: "POST",
    headers: {
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "192.0.2.60"
    },
    body: JSON.stringify({
      email: "existing@example.test",
      fullName: "Test User",
      companyName: "Test Cleaning",
      password: "a-secure-test-password-2026"
    })
  });
}

const genericResponse = {
  ok: true,
  message: "Если адрес можно зарегистрировать, на него будет отправлено письмо с дальнейшими инструкциями."
};

test("registration does not reveal an address that already belongs to an account", async () => {
  const db = makeDb({ existingUser: { id: "existing-user" } });
  const response = await register({
    request: request(),
    env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" }
  });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), genericResponse);
});

test("a concurrent duplicate-email insert race remains non-enumerating", async () => {
  const db = makeDb({ batchError: new Error("UNIQUE constraint failed: users.email") });
  const response = await register({
    request: request(),
    env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" }
  });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), genericResponse);
});

test("unexpected database failures are not disguised as successful registration", async () => {
  const db = makeDb({ batchError: new Error("D1 database unavailable") });
  const response = await register({
    request: request(),
    env: { DB: db, RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" }
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "registration_unavailable" });
});
