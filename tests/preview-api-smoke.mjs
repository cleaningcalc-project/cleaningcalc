import assert from "node:assert/strict";

const base = (process.env.BASE_URL || "https://saas-preview-d1-config.cleaningcalc.pages.dev").replace(/\/$/, "");
const password = "Preview-smoke-2026!";

async function request(path, { method = "GET", body, cookie } = {}) {
  const headers = { origin: base };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  const response = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual"
  });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  return { status: response.status, data, setCookie: response.headers.get("set-cookie") || "" };
}

function cookieFrom(result) {
  const match = result.setCookie.match(/(?:^|,\s*)(ck_session=[^;]+)/);
  assert.ok(match, "Expected an HttpOnly session cookie");
  return match[1];
}

function expectStatus(result, expected, label) {
  assert.equal(result.status, expected, label + ": " + JSON.stringify(result.data));
}

async function waitForHealth() {
  let last = null;
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      last = await request("/api/health");
      if (last.status === 200 && last.data.ok === true &&
          last.data.database === "connected" && last.data.schema === "ready") return;
    } catch (error) {
      last = { error: String(error) };
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw new Error("Preview health did not become ready: " + JSON.stringify(last));
}

await waitForHealth();

const pageResponse = await fetch(base + "/", { redirect: "manual" });
assert.equal(pageResponse.status, 200, "Preview homepage must load");
const csp = pageResponse.headers.get("content-security-policy") || "";
assert.match(csp, /default-src 'self'/, "Preview must send a restrictive Content-Security-Policy");
assert.equal(pageResponse.headers.get("x-content-type-options"), "nosniff");
assert.equal(pageResponse.headers.get("x-frame-options"), "DENY");
assert.equal(pageResponse.headers.get("referrer-policy"), "strict-origin-when-cross-origin");

const suffix = crypto.randomUUID().slice(0, 10);

const ownerA = await request("/api/auth/register", {
  method: "POST",
  body: {
    email: `preview-owner-${suffix}@example.test`,
    password,
    fullName: "Preview Smoke Owner",
    companyName: "Preview Smoke Company " + suffix
  }
});
expectStatus(ownerA, 201, "register first company");
const ownerCookie = cookieFrom(ownerA);

const me = await request("/api/auth/me", { cookie: ownerCookie });
expectStatus(me, 200, "load owner session");
assert.equal(me.data.role, "owner");

const customer = await request("/api/customers", {
  method: "POST",
  cookie: ownerCookie,
  body: { name: "Preview Smoke Customer", phone: "+79990000001" }
});
expectStatus(customer, 201, "create customer");

const quote = await request("/api/quotes", {
  method: "POST",
  cookie: ownerCookie,
  body: {
    customerId: customer.data.customer.id,
    cleaningType: "general",
    areaM2: 75,
    amountRub: 11250,
    calculation: { rooms: 3, windows: 2 }
  }
});
expectStatus(quote, 201, "save calculation");

const invitation = await request("/api/invitations", {
  method: "POST",
  cookie: ownerCookie,
  body: { email: `preview-cleaner-${suffix}@example.test`, role: "cleaner" }
});
expectStatus(invitation, 201, "create cleaner invitation");
assert.ok(invitation.data.invitation?.token, "Invitation must return one-time token");

const cleanerAccepted = await request("/api/invitations/accept", {
  method: "POST",
  body: {
    token: invitation.data.invitation.token,
    fullName: "Preview Smoke Cleaner",
    password
  }
});
expectStatus(cleanerAccepted, 200, "accept cleaner invitation");
const cleanerCookie = cookieFrom(cleanerAccepted);

const team = await request("/api/team", { cookie: ownerCookie });
expectStatus(team, 200, "load team");
const cleaner = team.data.members.find(item => item.email === `preview-cleaner-${suffix}@example.test`);
assert.ok(cleaner, "Invited cleaner must be present in the team");

const order = await request("/api/orders", {
  method: "POST",
  cookie: ownerCookie,
  body: {
    customerId: customer.data.customer.id,
    quoteId: quote.data.quote.id,
    assignedTo: cleaner.membership_id,
    amountRub: 11250,
    address: "Preview test address",
    scheduledAt: "2027-03-01T10:00"
  }
});
expectStatus(order, 201, "create order assigned to cleaner");

const schedule = await request("/api/orders/" + order.data.order.id, {
  method: "PATCH",
  cookie: ownerCookie,
  body: { status: "scheduled" }
});
expectStatus(schedule, 200, "schedule order");

const cleanerOrders = await request("/api/orders", { cookie: cleanerCookie });
expectStatus(cleanerOrders, 200, "cleaner sees assigned orders");
assert.equal(cleanerOrders.data.orders.length, 1);
assert.equal(cleanerOrders.data.orders[0].id, order.data.order.id);

const cleanerCrm = await request("/api/customers", { cookie: cleanerCookie });
expectStatus(cleanerCrm, 403, "cleaner cannot access CRM");

for (const status of ["in_progress", "completed"]) {
  const update = await request("/api/orders/" + order.data.order.id, {
    method: "PATCH",
    cookie: cleanerCookie,
    body: { status }
  });
  expectStatus(update, 200, "cleaner changes order to " + status);
}

const settings = {
  rates: { regular: 100, general: 150, after: 180 },
  extras: { windows: 100, fridge: 200, oven: 200, balcony: 100, ironing: 100, supplies: 150 },
  profile: { company: "Preview Smoke Company", phone: "+79990000001", city: "Saint Petersburg", validDays: 14 }
};
const savedSettings = await request("/api/settings", {
  method: "PUT",
  cookie: ownerCookie,
  body: { settings }
});
expectStatus(savedSettings, 200, "save company calculator settings");

const loadedSettings = await request("/api/settings", { cookie: ownerCookie });
expectStatus(loadedSettings, 200, "load company calculator settings");
assert.deepEqual(loadedSettings.data.settings, settings, "company settings must round-trip");

const ownerB = await request("/api/auth/register", {
  method: "POST",
  body: {
    email: `preview-other-owner-${suffix}@example.test`,
    password,
    fullName: "Preview Other Owner",
    companyName: "Preview Other Company " + suffix
  }
});
expectStatus(ownerB, 201, "register second company");
const otherCookie = cookieFrom(ownerB);

const otherCustomers = await request("/api/customers", { cookie: otherCookie });
expectStatus(otherCustomers, 200, "load second company's customers");
assert.equal(otherCustomers.data.customers.length, 0, "second company must not see first company's customers");

const crossTenantCustomer = await request("/api/customers/" + customer.data.customer.id, {
  method: "PATCH",
  cookie: otherCookie,
  body: { name: "Cross-tenant attempt" }
});
expectStatus(crossTenantCustomer, 404, "block cross-company customer access");

const otherQuotes = await request("/api/quotes", { cookie: otherCookie });
expectStatus(otherQuotes, 200, "load second company's quote history");
assert.equal(otherQuotes.data.quotes.length, 0, "second company must not see first company's calculations");

const crossTenantAssignment = await request("/api/orders", {
  method: "POST",
  cookie: otherCookie,
  body: { assignedTo: cleaner.membership_id, amountRub: 1000 }
});
expectStatus(crossTenantAssignment, 404, "block assigning another company's employee");

console.log(JSON.stringify({
  ok: true,
  preview: base,
  checks: [
    "D1 health and schema",
    "company registration and owner session",
    "customer and calculation persistence",
    "employee invitation and acceptance",
    "order assignment and employee workflow",
    "role-based CRM restriction",
    "company calculator settings persistence",
    "cross-company data isolation"
  ],
  testCompanySuffix: suffix
}, null, 2));
