import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as resendVerification } from "../functions/api/auth/resend-verification.js";

function makeDb({ inactiveMembership = false, invitation = null } = {}) {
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
          if (sql.includes("FROM invitations i")) return invitation;
          if (sql.includes("FROM company_memberships WHERE user_id")) return inactiveMembership ? { pending: 1 } : null;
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
  globalThis.fetch = async (_url, options) => {
    assert.ok(options.signal instanceof AbortSignal, "email delivery must have a bounded timeout");
    return new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
  };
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


test("stranded invited account does not receive an owner-style verification link", async () => {
  const db = makeDb({ inactiveMembership: true });
  const originalFetch = globalThis.fetch;
  let sent = false;
  globalThis.fetch = async () => { sent = true; return new Response("unexpected", { status: 200 }); };
  try {
    const response = await resendVerification({ request: request(), env: { ...env, DB: db } });
    assert.equal(response.status, 202);
    assert.equal(sent, false, "an expired or cancelled invitation must not be bypassed");
    assert.equal(db.calls.some(call => call.kind === "batch"), false, "no unbound verification token is created");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resending verification binds the token to the current valid invitation", async () => {
  const db = makeDb({ invitation: { id: "invite-current" } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: "email-current" }), { status: 200 });
  try {
    const response = await resendVerification({ request: request(), env: { ...env, DB: db } });
    assert.equal(response.status, 202);
    const batch = db.calls.find(call => call.kind === "batch");
    assert.ok(batch);
    assert.equal(batch.statements.length, 3);
    assert.match(batch.statements[0].sql, /INSERT INTO company_memberships/);
    assert.ok(batch.statements[0].sql.includes("ON CONFLICT(company_id, user_id) DO UPDATE"));
    assert.equal(batch.statements[2].values[2], "invite-current");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("a new company invitation can recover an unverified account stranded by an older invitation", async () => {
  const db = makeDb({
    inactiveMembership: true,
    invitation: { id: "invite-new-company", company_id: "company-new", role: "executor" },
  });
  const originalFetch = globalThis.fetch;
  let sent = false;
  globalThis.fetch = async (_url, options) => {
    sent = true;
    const message = JSON.parse(options.body);
    assert.deepEqual(message.to, ["person@example.test"]);
    assert.match(message.html, /verify_email=/);
    return new Response(JSON.stringify({ id: "email-recovery" }), { status: 200 });
  };
  try {
    const response = await resendVerification({ request: request(), env: { ...env, DB: db } });
    assert.equal(response.status, 202);
    assert.equal(sent, true, "the current valid invitation should restore the verification path");
    const batch = db.calls.find(call => call.kind === "batch");
    assert.ok(batch);
    assert.match(batch.statements[0].sql, /INSERT INTO company_memberships/);
    assert.deepEqual(batch.statements[0].values, ["user-1", "invite-new-company"]);
    assert.match(batch.statements[2].sql, /JOIN invitations i ON i.id = \?/);
    assert.match(batch.statements[2].sql, /m\.is_active = 0/);
    assert.equal(batch.statements[2].values[2], "invite-new-company");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider rejection and network failure invalidate the unsent verification token", async () => {
  for (const failure of [
    () => new Response("provider unavailable", { status: 503 }),
    () => { throw new Error("network unavailable"); },
  ]) {
    const db = makeDb();
    const originalFetch = globalThis.fetch;
    const originalError = console.error;
    globalThis.fetch = async () => failure();
    console.error = () => {};
    try {
      const response = await resendVerification({
        request: request(),
        env: { ...env, DB: db },
      });
      assert.equal(response.status, 202, "the endpoint must keep its generic response");
      assert.deepEqual(await response.json(), {
        ok: true,
        message: "Если для этого адреса ожидается подтверждение, письмо будет отправлено.",
      });
      const invalidations = db.calls.filter(call =>
        call.kind === "run" &&
        call.sql.includes("UPDATE email_verification_tokens SET used_at = unixepoch()") &&
        call.sql.includes("token_hash = ?")
      );
      assert.equal(invalidations.length, 1, "a token that could not be delivered must be invalidated");
      assert.equal(invalidations[0].values.length, 1);
      assert.equal(typeof invalidations[0].values[0], "string");
      assert.ok(invalidations[0].values[0].length > 20);
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalError;
    }
  }
});
