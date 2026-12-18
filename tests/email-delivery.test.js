import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as resendVerification } from "../functions/api/auth/resend-verification.js";

test("failed resend email delivery invalidates the newly created verification token", async () => {
  const executed = [];
  const db = {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          if (sql.includes("SELECT id, email FROM users")) {
            return { id: "user-1", email: "pending@example.test" };
          }
          if (sql.includes("SELECT i.id FROM invitations")) return null;
          return null;
        },
        async run() {
          executed.push({ sql, values });
          return { success: true };
        },
      };
      return statement;
    },
    async batch(statements) {
      for (const statement of statements) {
        executed.push({ batch: true });
      }
      return [];
    },
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("provider rejected message", { status: 500 });
  try {
    const response = await resendVerification({
      request: new Request("https://preview.example.test/api/auth/resend-verification", {
        method: "POST",
        headers: {
          Origin: "https://preview.example.test",
          "Content-Type": "application/json",
          "CF-Connecting-IP": "192.0.2.10",
        },
        body: JSON.stringify({ email: "pending@example.test" }),
      }),
      env: {
        DB: db,
        RESEND_API_KEY: "test-key",
        EMAIL_FROM: "test@example.test",
        APP_ORIGIN: "https://preview.example.test",
      },
    });

    assert.equal(response.status, 202);
    assert.equal((await response.json()).ok, true);
    assert.ok(
      executed.some((entry) =>
        entry.sql?.includes("UPDATE email_verification_tokens SET used_at = unixepoch()")
      ),
      "the undelivered verification token must be invalidated",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
