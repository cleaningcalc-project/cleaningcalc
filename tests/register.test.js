import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestPost as register } from "../functions/api/auth/register.js";

function makeDb() {
  return {
    prepare(sql) {
      const statement = {
        bind() { return statement; },
        async first() { return { attempts: 1 }; },
        async run() { return { meta: { changes: 1 } }; }
      };
      return statement;
    },
    async batch() { throw new Error("unique email constraint"); }
  };
}

test("registration does not reveal whether an email address is already registered", async () => {
  const request = new Request("https://preview.example.test/api/auth/register", {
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
  const response = await register({
    request,
    env: { DB: makeDb(), RESEND_API_KEY: "test-key", EMAIL_FROM: "test@example.test" }
  });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    ok: true,
    message: "Если адрес можно зарегистрировать, на него будет отправлено письмо с дальнейшими инструкциями."
  });
});
