import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as register } from "../functions/api/auth/register.js";
import { onRequestPost as resendVerification } from "../functions/api/auth/resend-verification.js";
import { onRequestPost as requestPasswordReset } from "../functions/api/auth/request-password-reset.js";
import { onRequestPost as invite } from "../functions/api/team/invitations.js";

const handlers = [
  ["registration", register, "/api/auth/register", {
    email: "person@example.test", fullName: "Person Example",
    companyName: "Example Company", password: "a-long-test-password",
  }],
  ["verification resend", resendVerification, "/api/auth/resend-verification", { email: "person@example.test" }],
  ["password reset request", requestPasswordReset, "/api/auth/request-password-reset", { email: "person@example.test" }],
  ["team invitation", invite, "/api/team/invitations", {
    companyId: "company-1", email: "person@example.test", role: "manager",
  }],
];

function makeRequest(path, body) {
  return new Request(`https://preview.example.test${path}`, {
    method: "POST",
    headers: {
      Origin: "https://preview.example.test",
      Cookie: "__Host-ck_session=unused",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "192.0.2.99",
    },
    body: JSON.stringify(body),
  });
}

for (const [label, handler, path, body] of handlers) {
  test(`${label} refuses a non-canonical configured email origin before database writes`, async () => {
    let databaseTouched = false;
    const statements = [];
    const DB = {
      prepare(sql) {
        databaseTouched = true;
        let values = [];
        const statement = {
          sql,
          bind(...args) { values = args; return statement; },
          async first() {
            if (sql.includes("FROM sessions s")) {
              return { id: "owner-1", email: "owner@example.test", full_name: "Owner" };
            }
            if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
            return null;
          },
          async run() {
            statements.push({ sql, values });
            return { success: true, meta: { changes: 1 } };
          },
        };
        return statement;
      },
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("email must not be sent for an invalid configured origin");
    };
    try {
      const response = await handler({
        request: makeRequest(path, body),
        env: {
          DB,
          RESEND_API_KEY: "test-key",
          EMAIL_FROM: "auth@example.test",
          APP_ORIGIN: "http://attacker.example",
        },
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "email_origin_not_configured" });
      if (label === "team invitation") {\n        assert.equal(databaseTouched, true, "authentication and rate-limit checks run before origin validation");\n        assert.equal(statements.some(item => item.sql.includes("INSERT INTO invitations")), false);\n      } else {\n        assert.equal(databaseTouched, false, "origin validation runs before database access");\n      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}
