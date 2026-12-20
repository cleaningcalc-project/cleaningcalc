import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost as register } from "../functions/api/auth/register.js";

function makeDb({ failPrepare = false, failBatch = false, invitation = null, batchChanges = null, invitationState = { invitation_valid: 1, user_exists: 1 } } = {}) {
  const batchStatements = [];
  return {
    batchStatements,
    prepare(sql) {
      if (failPrepare) throw new Error("mock database failure");
      const statement = {
        sql,
        values: [],
        bind(...values) {
          this.values = values;
          return this;
        },
        async run() {
          return { success: true, meta: { changes: 1 } };
        },
        async first() {
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) {
            return { attempts: 1 };
          }
          if (sql.includes("FROM invitations i")) return invitation;
          if (sql.includes("AS invitation_valid")) return invitationState;
          return null;
        },
      };
      return statement;
    },
    async batch(statements) {
      batchStatements.push(...statements);
      if (failBatch) throw new Error("UNIQUE constraint failed: users.email");
      return statements.map((_, index) => ({ success: true, meta: { changes: batchChanges?.[index] ?? 1 } }));
    },
  };
}

function registrationRequest(overrides = {}) {
  return new Request("https://preview.example.test/api/auth/register", {
    method: "POST",
    headers: {
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "192.0.2.30",
    },
    body: JSON.stringify({
      fullName: "Preview Test",
      companyName: "Preview Cleaning Ltd",
      email: "registration@example.test",
      city: "Tallinn",
      phone: "+37200000000",
      password: "a-secure-test-password-2026",
      ...overrides,
    }),
  });
}

test("registration creates the user, company, owner membership, settings and verification token", async () => {
  const db = makeDb();
  const originalFetch = globalThis.fetch;
  let sentEmail = false;
  globalThis.fetch = async (url, options) => {
    sentEmail = String(url) === "https://api.resend.com/emails" &&
      options.method === "POST" &&
      options.headers.authorization === "Bearer test-resend-key";
    return new Response(JSON.stringify({ id: "email-test-id" }), { status: 200 });
  };

  try {
    const response = await register({
      request: registrationRequest(),
      env: {
        DB: db,
        RESEND_API_KEY: "test-resend-key",
        EMAIL_FROM: "test@example.test",
        APP_ORIGIN: "https://preview.example.test",
      },
    });

    assert.equal(response.status, 202);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.verificationEmailSent, true);
    assert.equal(db.batchStatements.length, 5);
    assert.match(db.batchStatements[0].sql, /INSERT INTO users/);
    assert.match(db.batchStatements[1].sql, /INSERT INTO companies/);
    assert.match(db.batchStatements[2].sql, /INSERT INTO company_memberships/);
    assert.match(db.batchStatements[3].sql, /INSERT INTO company_settings/);
    assert.match(db.batchStatements[4].sql, /INSERT INTO email_verification_tokens/);
    assert.equal(sentEmail, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registration returns a safe 503 when email secrets are missing", async () => {
  const response = await register({
    request: registrationRequest(),
    env: { DB: makeDb() },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "email_service_not_configured" });
});

test("unexpected registration errors are logged and returned as safe JSON", async () => {
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    const response = await register({
      request: registrationRequest(),
      env: {
        DB: makeDb({ failPrepare: true }),
        RESEND_API_KEY: "test-resend-key",
        EMAIL_FROM: "test@example.test",
      },
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "internal_server_error" });
    assert.match(response.headers.get("content-type"), /application\/json/);
  } finally {
    console.error = originalConsoleError;
  }
});


test("invited employee registration creates an inactive membership linked to the invitation", async () => {
  const db = makeDb({
    invitation: {
      id: "invite-1",
      company_id: "company-existing",
      role: "executor",
      company_name: "Existing Cleaning Ltd",
    },
  });
  const originalFetch = globalThis.fetch;
  let emailBody = "";
  globalThis.fetch = async (_url, options) => {
    emailBody = options.body;
    return new Response(JSON.stringify({ id: "invite-verification-email" }), { status: 200 });
  };

  try {
    const response = await register({
      request: registrationRequest({
        companyName: "",
        invitationToken: "i".repeat(40),
      }),
      env: {
        DB: db,
        RESEND_API_KEY: "test-resend-key",
        EMAIL_FROM: "test@example.test",
        APP_ORIGIN: "https://preview.example.test",
      },
    });

    assert.equal(response.status, 202);
    assert.equal((await response.json()).verificationEmailSent, true);
    assert.equal(db.batchStatements.length, 4);
    assert.match(db.batchStatements[0].sql, /INSERT INTO users/);
    assert.match(db.batchStatements[1].sql, /INSERT INTO company_memberships/);
    assert.match(db.batchStatements[1].sql, /SELECT i.company_id, \?, i.role, 0/);
    assert.equal(db.batchStatements[1].values[0], db.batchStatements[1].values[1]);
    assert.equal(db.batchStatements[1].values[2], "invite-1");
    assert.equal(db.batchStatements[1].values[3], "registration@example.test");
    assert.match(db.batchStatements[0].sql, /INSERT INTO users[\s\S]*FROM invitations/);
    assert.match(db.batchStatements[1].sql, /INSERT INTO company_memberships[\s\S]*FROM invitations/);
    assert.match(db.batchStatements[2].sql, /INSERT INTO email_verification_tokens[\s\S]*JOIN invitations/);
    assert.match(db.batchStatements[3].sql, /DELETE FROM users/);
    assert.doesNotMatch(db.batchStatements.map(statement => statement.sql).join("\n"), /INSERT INTO companies|INSERT INTO company_settings/);
    const parsedEmail = JSON.parse(emailBody);
    assert.match(parsedEmail.html, /Existing Cleaning Ltd/);
    assert.match(parsedEmail.html, /auth\.html\?verify_email=/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("existing invited email is directed to log in instead of creating a duplicate account", async () => {
  const db = makeDb({
    invitation: {
      id: "invite-existing",
      company_id: "company-existing",
      role: "manager",
      company_name: "Existing Cleaning Ltd",
    },
    batchChanges: [0, 0, 0, 1],
  });
  const response = await register({
    request: registrationRequest({ companyName: "", invitationToken: "e".repeat(40) }),
    env: {
      DB: db,
      RESEND_API_KEY: "test-resend-key",
      EMAIL_FROM: "test@example.test",
    },
  });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "account_already_exists" });
  assert.equal(db.batchStatements.length, 4);
});

test("D1 unique-email failure for an existing invited account returns the sign-in guidance", async () => {
  const db = makeDb({
    failBatch: true,
    invitation: {
      id: "invite-existing",
      company_id: "company-existing",
      role: "manager",
      company_name: "Existing Cleaning Ltd",
    },
    invitationState: { invitation_valid: 1, user_exists: 1 },
  });
  const response = await register({
    request: registrationRequest({ companyName: "", invitationToken: "u".repeat(40) }),
    env: {
      DB: db,
      RESEND_API_KEY: "test-resend-key",
      EMAIL_FROM: "test@example.test",
    },
  });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "account_already_exists" });
  assert.equal(db.batchStatements.length, 4);
});

test("invitation cancelled between lookup and write batch cannot create an orphaned account", async () => {
  const db = makeDb({
    invitation: {
      id: "invite-raced",
      company_id: "company-existing",
      role: "executor",
      company_name: "Existing Cleaning Ltd",
    },
    batchChanges: [0, 0, 0, 1],
    invitationState: { invitation_valid: 0, user_exists: 0 },
  });
  const response = await register({
    request: registrationRequest({ companyName: "", invitationToken: "r".repeat(40) }),
    env: {
      DB: db,
      RESEND_API_KEY: "test-resend-key",
      EMAIL_FROM: "test@example.test",
    },
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invitation_invalid_or_expired" });
  assert.equal(db.batchStatements.length, 4);
  assert.match(db.batchStatements[0].sql, /accepted_at IS NULL AND expires_at > unixepoch\(\)/);
  assert.match(db.batchStatements[3].sql, /DELETE FROM users/);
});

test("invitation registration rejects an email that does not match the invitation", async () => {
  const db = makeDb({ invitation: null });
  const response = await register({
    request: registrationRequest({ invitationToken: "i".repeat(40) }),
    env: {
      DB: db,
      RESEND_API_KEY: "test-resend-key",
      EMAIL_FROM: "test@example.test",
    },
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invitation_invalid_or_expired" });
  assert.equal(db.batchStatements.length, 0);
});
