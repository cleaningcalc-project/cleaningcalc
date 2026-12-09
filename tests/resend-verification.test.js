import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as resendVerification } from "../functions/api/auth/resend-verification.js";

function makeDb({ linkedInvitationId = null } = {}) {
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
          if (sql.includes("FROM users WHERE email")) return { id: "user-1", email: "person@example.test" };
          if (sql.includes("FROM email_verification_tokens")) return { invitation_id: linkedInvitationId };
          if (sql.includes("FROM invitations i")) return linkedInvitationId ? { id: linkedInvitationId } : null;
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
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
}

function request(email = " Person@Example.Test ") {
  return new Request("https://preview.example.test/api/auth/resend-verification", {
    method: "POST",
    headers: {
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "192.0.2.55",
    },
    body: JSON.stringify({ email }),
  });
}

const env = {
  RESEND_API_KEY: "test-key",
  EMAIL_FROM: "auth@example.test",
  APP_ORIGIN: "https://preview.example.test",
};

test("verification resend applies both IP and normalized-email rate limits", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
  try {
    const response = await resendVerification({ request: request(), env: { ...env, DB: db } });
    assert.equal(response.status, 202);
    const buckets = db.calls.filter(call => call.kind === "run" && call.sql.includes("INSERT INTO auth_rate_limits"));
    assert.equal(buckets.length, 2, "one IP bucket and one account bucket must be recorded");
    assert.notEqual(buckets[0].values[0], buckets[1].values[0]);
    const cleanupWrites = db.calls.filter(call => call.kind === "run" && call.sql.includes("DELETE FROM auth_rate_limits"));
    assert.equal(cleanupWrites.length, 1, "expired buckets are pruned once per request");
    assert.equal(db.calls.some(call => call.kind === "batch"), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("resend keeps the original invitation when the same email has invitations from multiple companies", async () => {
  const db = makeDb({ linkedInvitationId: "invite-original" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: "email-original-invite" }), { status: 200 });
  try {
    const response = await resendVerification({
      request: request(),
      env: { ...env, DB: db },
    });
    assert.equal(response.status, 202);
    const previousTokenLookup = db.calls.find(call =>
      call.kind === "first" && call.sql.includes("FROM email_verification_tokens")
    );
    assert.ok(previousTokenLookup);
    assert.deepEqual(previousTokenLookup.values, ["user-1"]);
    assert.match(previousTokenLookup.sql, /ORDER BY created_at DESC LIMIT 1/);

    const invitationLookup = db.calls.find(call =>
      call.kind === "first" && call.sql.includes("FROM invitations i")
    );
    assert.ok(invitationLookup);
    assert.deepEqual(invitationLookup.values, ["user-1", "invite-original", "person@example.test"]);

    const batch = db.calls.find(call => call.kind === "batch").statements;
    assert.equal(batch[1].values[3], "invite-original");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
