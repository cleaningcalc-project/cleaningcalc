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
          if (sql.startsWith("SELECT role FROM company_memberships")) {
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
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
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

test("settings GET: only calculation-capable roles can read company pricing", async () => {
  for (const role of ["owner", "administrator", "manager"]) {
    assert.equal(
      await status(getSettings, role, request(`/api/settings?companyId=${COMPANY}`)),
      200,
      `${role} should read settings`,
    );
  }
  assert.equal(
    await status(getSettings, "executor", request(`/api/settings?companyId=${COMPANY}`)),
    403,
    "executor must not read company pricing",
  );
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
        async run() { return { success: true, meta: { changes: 1 } }; },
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


import { onRequestGet as getSubscription } from "../functions/api/subscription.js";
import { onRequestPost as quoteSubscription } from "../functions/api/subscription/quote.js";

function billingDb(role, companyId = COMPANY) {
  return {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM company_memberships")) {
            return values[0] === companyId && values[1] === USER.id ? { role } : null;
          }
          if (sql.includes("FROM company_subscriptions")) return null;
          if (sql.includes("FROM subscription_plans")) {
            return {
              code: "starter", displayName: "Старт",
              priceMonthlyRub: 990, priceYearlyRub: 9900,
              currency: "RUB", maxActiveSeats: 3,
              maxOrdersPerPeriod: 100, featuresJson: '{"quotes":true}',
            };
          }
          if (sql.includes("AS activeSeats")) {
            return { activeSeats: 1, pendingInvitations: 0, ordersInPeriod: 0 };
          }
          return null;
        },
        async all() { return { results: [] }; },
        async run() { return { success: true }; },
      };
      return statement;
    },
  };
}

test("SaaS subscription data is visible only to owner and administrator", async () => {
  for (const role of ["owner", "administrator"]) {
    const response = await getSubscription({
      request: request(`/api/subscription?companyId=${COMPANY}`),
      env: { DB: billingDb(role) },
    });
    assert.equal(response.status, 200, `${role} may view subscription and usage`);
  }
  for (const role of ["manager", "executor"]) {
    const response = await getSubscription({
      request: request(`/api/subscription?companyId=${COMPANY}`),
      env: { DB: billingDb(role) },
    });
    assert.equal(response.status, 403, `${role} must not view billing data`);
  }
});

test("SaaS subscription quote is available only to owner and administrator", async () => {
  const payload = { companyId: COMPANY, planCode: "starter", interval: "monthly" };
  for (const role of ["owner", "administrator"]) {
    const response = await quoteSubscription({
      request: request("/api/subscription/quote", "POST", payload),
      env: { DB: billingDb(role) },
    });
    assert.equal(response.status, 200, `${role} may request an informational plan quote`);
    assert.equal((await response.json()).quote.informationalOnly, true);
  }
  for (const role of ["manager", "executor"]) {
    const response = await quoteSubscription({
      request: request("/api/subscription/quote", "POST", payload),
      env: { DB: billingDb(role) },
    });
    assert.equal(response.status, 403, `${role} must not request billing quotes`);
  }
});

test("SaaS billing endpoints reject membership in another company", async () => {
  const response = await getSubscription({
    request: request("/api/subscription?companyId=another-company"),
    env: { DB: billingDb("owner", COMPANY) },
  });
  assert.equal(response.status, 403);
  const quote = await quoteSubscription({
    request: request("/api/subscription/quote", "POST", {
      companyId: "another-company", planCode: "starter", interval: "monthly",
    }),
    env: { DB: billingDb("owner", COMPANY) },
  });
  assert.equal(quote.status, 403);
});


import { onRequestGet as getOrderAssignees } from "../functions/api/orders/assignees.js";
import { onRequestGet as getOrderEvents } from "../functions/api/orders/events.js";

function orderAccessDb(role, { companyId = COMPANY, assignedTo = USER.id } = {}) {
  return {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM orders o")) return { assignedTo };
          if (sql.startsWith("SELECT role FROM company_memberships")) {
            return values[0] === companyId && values[1] === USER.id ? { role } : null;
          }
          return null;
        },
        async all() {
          if (sql.includes("FROM company_memberships m JOIN users")) {
            return { results: [{ userId: "executor-1", fullName: "Исполнитель", email: "worker@example.test" }] };
          }
          if (sql.includes("FROM order_events e")) return { results: [] };
          return { results: [] };
        },
      };
      return statement;
    },
  };
}

test("order assignee directory is limited to company managers", async () => {
  for (const role of ["owner", "administrator", "manager"]) {
    const response = await getOrderAssignees({
      request: request(`/api/orders/assignees?companyId=${COMPANY}`),
      env: { DB: orderAccessDb(role) },
    });
    assert.equal(response.status, 200, `${role} may list company executors`);
  }
  for (const role of ["executor", "unknown"]) {
    const response = await getOrderAssignees({
      request: request(`/api/orders/assignees?companyId=${COMPANY}`),
      env: { DB: orderAccessDb(role) },
    });
    assert.equal(response.status, 403, `${role} must not enumerate executors`);
  }
});

test("order event history is tenant-scoped and executor-scoped", async () => {
  const foreignCompany = await getOrderEvents({
    request: request("/api/orders/events?companyId=another-company&orderId=order-1"),
    env: { DB: orderAccessDb("owner") },
  });
  assert.equal(foreignCompany.status, 403);

  const otherExecutorOrder = await getOrderEvents({
    request: request(`/api/orders/events?companyId=${COMPANY}&orderId=order-1`),
    env: { DB: orderAccessDb("executor", { assignedTo: "someone-else" }) },
  });
  assert.equal(otherExecutorOrder.status, 403);

  const assignedExecutorOrder = await getOrderEvents({
    request: request(`/api/orders/events?companyId=${COMPANY}&orderId=order-1`),
    env: { DB: orderAccessDb("executor", { assignedTo: USER.id }) },
  });
  assert.equal(assignedExecutorOrder.status, 200);
});


import { onRequestGet as getSubscriptionEvents } from "../functions/api/subscription/events.js";

test("subscription event history is restricted to owner and administrator", async () => {
  for (const role of ["owner", "administrator"]) {
    const response = await getSubscriptionEvents({
      request: request(`/api/subscription/events?companyId=${COMPANY}`),
      env: { DB: billingDb(role) },
    });
    assert.equal(response.status, 200, `${role} may inspect billing event history`);
  }
  for (const role of ["manager", "executor", "unexpected-role"]) {
    const response = await getSubscriptionEvents({
      request: request(`/api/subscription/events?companyId=${COMPANY}`),
      env: { DB: billingDb(role) },
    });
    assert.equal(response.status, 403, `${role} must not inspect billing event history`);
  }
});

test("subscription event history cannot cross company boundaries", async () => {
  const response = await getSubscriptionEvents({
    request: request("/api/subscription/events?companyId=another-company"),
    env: { DB: billingDb("owner", COMPANY) },
  });
  assert.equal(response.status, 403);
});
