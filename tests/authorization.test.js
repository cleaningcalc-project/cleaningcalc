import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestGet as getCalculations, onRequestPost as createCalculation } from "../functions/api/calculations.js";
import { onRequestGet as getSettings, onRequestPut as updateSettings } from "../functions/api/settings.js";

const USER = { id: "user-1", email: "user@example.test", full_name: "Test User" };
const COMPANY = "company-1";

function fakeDb(role, companyId = COMPANY) {
  const writes = [];
  const batches = [];
  return {
    writes,
    batches,
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) {
          values = args;
          return statement;
        },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM company_memberships")) {
            return values[1] === companyId && values[0] === USER.id ? { role } : null;
          }
          if (sql.includes("FROM companies c")) {
            return {
              id: COMPANY,
              name: "Test Company",
              city: null,
              phone: null,
              rates: '{"regular":90,"general":160,"after":220}',
              extras: '{"windows":350,"fridge":700,"oven":800,"balcony":900,"ironing":600,"supplies":400}',
              validDays: 7,
            };
          }
          if (sql.includes("FROM company_settings")) {
            return {
              rates_json: '{"regular":90,"general":160,"after":220}',
              extras_json: '{"windows":350,"fridge":700,"oven":800,"balcony":900,"ironing":600,"supplies":400}',
            };
          }
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          writes.push({ sql, values });
          return { success: true };
        },
      };
      return statement;
    },
    async batch(statements) {
      batches.push(statements);
      return [];
    },
  };
}

function request(path, method = "GET", body) {
  const headers = {
    Cookie: "__Host-ck_session=test-session",
    Origin: "https://preview.example.test",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`https://preview.example.test${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function status(handler, role, req, companyId = COMPANY) {
  const response = await handler({
    request: req,
    env: { DB: fakeDb(role, companyId) },
  });
  return response.status;
}

test("calculations GET: owner, administrator and manager allowed; executor denied", async () => {
  for (const role of ["owner", "administrator", "manager"]) {
    assert.equal(
      await status(getCalculations, role, request(`/api/calculations?companyId=${COMPANY}`)),
      200,
      `${role} should read company calculations`,
    );
  }
  assert.equal(
    await status(getCalculations, "executor", request(`/api/calculations?companyId=${COMPANY}`)),
    403,
  );
});

test("calculations POST: owner, administrator and manager allowed; executor denied", async () => {
  const payload = {
    companyId: COMPANY,
    type: "regular",
    area: 50,
    rooms: 2,
    bathrooms: 1,
    windowsCount: 0,
    extras: {},
  };
  for (const role of ["owner", "administrator", "manager"]) {
    assert.equal(
      await status(createCalculation, role, request("/api/calculations", "POST", payload)),
      201,
      `${role} should create a calculation`,
    );
  }
  assert.equal(
    await status(createCalculation, "executor", request("/api/calculations", "POST", payload)),
    403,
  );
});

test("settings GET: every active role can read company settings", async () => {
  for (const role of ["owner", "administrator", "manager", "executor"]) {
    assert.equal(
      await status(getSettings, role, request(`/api/settings?companyId=${COMPANY}`)),
      200,
      `${role} should read settings`,
    );
  }
});

test("settings PUT: only owner and administrator can update settings", async () => {
  const payload = {
    companyId: COMPANY,
    rates: { regular: 90, general: 160, after: 220 },
    extras: { windows: 350, fridge: 700, oven: 800, balcony: 900, ironing: 600, supplies: 400 },
    validDays: 7,
  };
  for (const role of ["owner", "administrator"]) {
    assert.equal(
      await status(updateSettings, role, request("/api/settings", "PUT", payload)),
      200,
      `${role} should update settings`,
    );
  }
  for (const role of ["manager", "executor"]) {
    assert.equal(
      await status(updateSettings, role, request("/api/settings", "PUT", payload)),
      403,
      `${role} must not update settings`,
    );
  }
});

test("membership in a different company does not grant access", async () => {
  assert.equal(
    await status(
      getCalculations,
      "owner",
      request("/api/calculations?companyId=another-company"),
      COMPANY,
    ),
    403,
  );
});


import { onRequestPost as createInvitation } from "../functions/api/team/invitations.js";

function invitationDb(memberRole) {
  return {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          if (sql.includes("FROM company_memberships") && sql.includes("is_active = 1")) {
            return { role: memberRole };
          }
          if (sql.includes("FROM company_memberships m")) return null;
          if (sql.includes("SELECT name FROM companies")) return { name: "Test Company" };
          return null;
        },
        async run() { return { success: true }; },
      };
      return statement;
    },
  };
}

function invitationRequest(role) {
  return new Request("https://preview.example.test/api/team/invitations", {
    method: "POST",
    headers: {
      Cookie: "__Host-ck_session=test-session",
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ companyId: COMPANY, email: "new@example.test", role }),
  });
}

test("administrator cannot grant administrator role", async () => {
  const response = await createInvitation({
    request: invitationRequest("administrator"),
    env: {
      DB: invitationDb("administrator"),
      RESEND_API_KEY: "test-key",
      EMAIL_FROM: "test@example.test",
    },
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "forbidden" });
});

test("owner may grant administrator role", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("{}", { status: 200 });
  try {
    const response = await createInvitation({
      request: invitationRequest("administrator"),
      env: {
        DB: invitationDb("owner"),
        RESEND_API_KEY: "test-key",
        EMAIL_FROM: "test@example.test",
        APP_ORIGIN: "https://preview.example.test",
      },
    });
    assert.equal(response.status, 201);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("manager and executor cannot invite team members", async () => {
  for (const role of ["manager", "executor"]) {
    const response = await createInvitation({
      request: invitationRequest("manager"),
      env: {
        DB: invitationDb(role),
        RESEND_API_KEY: "test-key",
        EMAIL_FROM: "test@example.test",
      },
    });
    assert.equal(response.status, 403, `${role} must not invite team members`);
  }
});

test("administrator can invite managers and executors", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("{}", { status: 200 });
  try {
    for (const invitedRole of ["manager", "executor"]) {
      const response = await createInvitation({
        request: invitationRequest(invitedRole),
        env: {
          DB: invitationDb("administrator"),
          RESEND_API_KEY: "test-key",
          EMAIL_FROM: "test@example.test",
          APP_ORIGIN: "https://preview.example.test",
        },
      });
      assert.equal(response.status, 201);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("settings GET rejects access to another company's settings", async () => {
  const response = await getSettings({
    request: request(`/api/settings?companyId=another-company`),
    env: { DB: fakeDb("owner", COMPANY) },
  });
  assert.equal(response.status, 403);
});

test("settings PUT rejects cross-company updates without writing", async () => {
  const db = fakeDb("owner", COMPANY);
  const payload = {
    companyId: "another-company",
    rates: { regular: 90, general: 160, after: 220 },
    extras: { windows: 350, fridge: 700, oven: 800, balcony: 900, ironing: 600, supplies: 400 },
    validDays: 7,
  };
  const response = await updateSettings({
    request: request("/api/settings", "PUT", payload),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.batches.length, 0, "a cross-company request must not execute a D1 batch");
  assert.equal(db.writes.length, 0, "a cross-company request must not execute a D1 write");
});

test("calculations GET rejects access to another company's history", async () => {
  const response = await getCalculations({
    request: request("/api/calculations?companyId=another-company"),
    env: { DB: fakeDb("owner", COMPANY) },
  });
  assert.equal(response.status, 403);
});


test("calculation creation rejects a forged company ID before any tenant data is read or written", async () => {
  const db = fakeDb("owner", COMPANY);
  const payload = {
    companyId: "another-company",
    type: "regular",
    area: 50,
    rooms: 2,
    bathrooms: 1,
    windowsCount: 0,
    extras: {},
  };
  const response = await createCalculation({
    request: request("/api/calculations", "POST", payload),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "forbidden" });
  assert.equal(db.batches.length, 0);
  assert.equal(db.writes.length, 0);
});

test("calculation history does not disclose records when a user supplies another tenant ID", async () => {
  const db = fakeDb("owner", COMPANY);
  const response = await getCalculations({
    request: request("/api/calculations?companyId=another-company"),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "forbidden" });
  assert.equal(db.batches.length, 0);
  assert.equal(db.writes.length, 0);
});
