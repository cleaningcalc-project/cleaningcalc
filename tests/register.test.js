import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as register } from "../functions/api/auth/register.js";

function makeDb({ invitation = null, changes = [] } = {}) {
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
          if (sql.includes("FROM invitations i")) return invitation;
          if (sql.includes("AS invitation_valid")) return { invitation_valid: 1, user_exists: 0 };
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
      calls.push({
        kind: "batch",
        statements: statements.map((statement) => ({
          sql: statement.sql,
          values: statement.values || [],
        })),
      });
      return statements.map((_, index) => ({
        success: true,
        meta: { changes: changes[index] ?? 1 },
      }));
    },
  };
}

function request(body) {
  return new Request("https://preview.example.test/api/auth/register", {
    method: "POST",
    headers: {
      Origin: "https://preview.example.test",
      "CF-Connecting-IP": "192.0.2.77",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

const env = {
  RESEND_API_KEY: "test-key",
  EMAIL_FROM: "auth@example.test",
  APP_ORIGIN: "https://preview.example.test",
};

const ownerBody = {
  email: " Owner@Example.Test ",
  fullName: "Owner Example",
  companyName: 'Clean <Team> "A"',
  city: "Санкт-Петербург",
  phone: "+79990000000",
  password: "a-very-long-test-password",
};

test("owner registration atomically creates user, company, owner membership, settings and verification token", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (_url, options) => {
    assert.ok(options.signal instanceof AbortSignal, "email delivery must have a bounded timeout");
    sent = JSON.parse(options.body);
    return new Response(JSON.stringify({ id: "email-owner" }), { status: 200 });
  };
  try {
    const response = await register({
      request: request(ownerBody),
      env: { ...env, DB: db },
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), {
      ok: true,
      verificationEmailSent: true,
      message: "Проверьте почту и подтвердите адрес, чтобы активировать аккаунт.",
    });
    const batch = db.calls.find((call) => call.kind === "batch").statements;
    assert.equal(batch.length, 5);
    assert.match(batch[0].sql, /INSERT INTO users/);
    assert.equal(batch[0].values[1], "owner@example.test");
    assert.match(batch[1].sql, /INSERT INTO companies/);
    assert.equal(batch[1].values[1], 'Clean <Team> "A"');
    assert.match(batch[2].sql, /'owner'/);
    assert.match(batch[3].sql, /INSERT INTO company_settings/);
    assert.match(batch[4].sql, /INSERT INTO email_verification_tokens/);
    assert.equal(batch[4].values.length, 3, "owner verification token has no invitation binding");
    assert.deepEqual(sent.to, ["owner@example.test"]);
    assert.match(sent.html, /Clean &lt;Team&gt; &quot;A&quot;/);
    assert.match(sent.html, /verify_email=/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Node runtime registration stores the stronger PBKDF2 hash", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: "email-node-runtime" }), { status: 200 });
  try {
    const response = await register({ request: request(ownerBody), env: { ...env, DB: db, NODE_RUNTIME: "1" } });
    assert.equal(response.status, 202);
    const userInsert = db.calls.find(call => call.kind === "batch").statements[0];
    assert.equal(userInsert.values[2].split("$")[1], "600000");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("invited registration creates only an inactive membership for the invited company", async () => {
  const invitation = {
    id: "invite-1",
    company_id: "company-1",
    role: "executor",
    company_name: "Client Company",
  };
  const db = makeDb({ invitation });
  const originalFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (_url, options) => {
    sent = JSON.parse(options.body);
    return new Response(JSON.stringify({ id: "email-invite" }), { status: 200 });
  };
  try {
    const response = await register({
      request: request({
        email: "worker@example.test",
        fullName: "Worker Example",
        password: "another-long-password",
        invitationToken: "i".repeat(40),
      }),
      env: { ...env, DB: db },
    });
    assert.equal(response.status, 202);
    const batch = db.calls.find((call) => call.kind === "batch").statements;
    assert.equal(batch.length, 4);
    assert.match(batch[0].sql, /INSERT INTO users/);
    assert.match(batch[1].sql, /INSERT INTO company_memberships/);
    assert.match(batch[1].sql, /i\.role, 0/);
    assert.match(batch[2].sql, /INSERT INTO email_verification_tokens/);
    assert.equal(batch[2].values[2], "invite-1");
    assert.match(batch[3].sql, /DELETE FROM users/);
    assert.deepEqual(sent.to, ["worker@example.test"]);
    assert.match(sent.html, /пригласили присоединиться/);
    assert.match(sent.html, /Client Company/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("invalid invitation never creates an account or sends email", async () => {
  const db = makeDb({ invitation: null });
  const originalFetch = globalThis.fetch;
  let sent = false;
  globalThis.fetch = async () => { sent = true; throw new Error("unexpected mail"); };
  try {
    const response = await register({
      request: request({
        email: "worker@example.test",
        fullName: "Worker Example",
        password: "another-long-password",
        invitationToken: "i".repeat(40),
      }),
      env: { ...env, DB: db },
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invitation_invalid_or_expired" });
    assert.equal(db.calls.some((call) => call.kind === "batch"), false);
    assert.equal(sent, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registration email delivery failure leaves a recoverable account and reports resend path", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("provider unavailable", { status: 503 });
  try {
    const response = await register({
      request: request(ownerBody),
      env: { ...env, DB: db },
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), {
      ok: true,
      verificationEmailSent: false,
      message: "Аккаунт создан. Не удалось отправить письмо; запросите повторную отправку подтверждения.",
    });
    assert.equal(db.calls.filter((call) => call.kind === "batch").length, 1);
    const invalidation = db.calls.find((call) =>
      call.kind === "run" &&
      call.sql.includes("UPDATE email_verification_tokens SET used_at = unixepoch()")
    );
    assert.ok(invalidation, "an undelivered verification token must be invalidated");
    assert.equal(invalidation.values.length, 1);
    assert.equal(invalidation.values[0].length, 64, "only the token hash is used for cleanup");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registration network failure invalidates the undelivered verification token", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  globalThis.fetch = async () => { throw new Error("network unavailable"); };
  console.error = () => {};
  try {
    const response = await register({
      request: request(ownerBody),
      env: { ...env, DB: db },
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), {
      ok: true,
      verificationEmailSent: false,
      message: "Аккаунт создан. Не удалось отправить письмо; запросите повторную отправку подтверждения.",
    });
    const invalidation = db.calls.find(call =>
      call.kind === "run" &&
      call.sql.includes("UPDATE email_verification_tokens SET used_at = unixepoch()")
    );
    assert.ok(invalidation, "a token from a failed network delivery must be invalidated");
    assert.equal(invalidation.values.length, 1);
    assert.equal(invalidation.values[0].length, 64);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});
