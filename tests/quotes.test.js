import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestPost as shareQuote } from "../functions/api/quotes/share.js";
import { onRequestGet as readPublicQuote } from "../functions/api/quotes/public.js";
import { onRequestGet as listQuoteLinks } from "../functions/api/quotes/index.js";
import { onRequestPost as revokeQuote } from "../functions/api/quotes/revoke.js";

const USER = { id: "user-1", email: "owner@example.test", full_name: "Test Owner" };
const COMPANY = "company-1";
const CALCULATION = "calculation-1";
const TOKEN_ROW = {
  id: CALCULATION, cleaningType: "regular", area: 50, rooms: 2, bathrooms: 1,
  windowsCount: 2, baseAmount: 4500, extrasAmount: 700, adjustmentAmount: 0,
  totalAmount: 5200, details: JSON.stringify({ extras: [{ key: "windows", quantity: 2, unitPrice: 350, amount: 700 }] }),
  createdAt: 1760000000, clientName: "Client Name", clientCity: "Санкт-Петербург",
  companyName: "Чистый дом", companyCity: "Санкт-Петербург", companyPhone: "+79990000000",
  expiresAt: Math.floor(Date.now() / 1000) + 86400,
};

function makeDb({ role = "owner", quote = TOKEN_ROW, links = [], validDays = 7, changes = 1, calculationExists = true } = {}) {
  const writes = [];
  const reads = [];
  const db = {
    writes, reads,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        values() { return values; },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM company_memberships")) return { role };
          if (sql.includes("SELECT attempts FROM auth_rate_limits")) return { attempts: 1 };
          if (sql.includes("FROM calculations WHERE id = ?")) return calculationExists ? { id: CALCULATION } : null;
          if (sql.includes("FROM company_settings")) return { valid_days: validDays };
          if (sql.includes("FROM public_quote_links q")) return quote;
          return null;
        },
        async all() {
          reads.push({ sql, values });
          if (sql.includes("FROM public_quote_links q")) return { results: links };
          return { results: [] };
        },
        async run() {
          writes.push({ sql, values });
          return { success: true, meta: { changes } };
        },
      };
      return statement;
    },
  };
  return db;
}

function postRequest(path, body) {
  return new Request("https://preview.example.test" + path, {
    method: "POST",
    headers: {
      Cookie: "__Host-ck_session=test-session",
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("sharing creates an unguessable customer URL and stores only its token hash", async () => {
  const db = makeDb();
  const response = await shareQuote({
    request: postRequest("/api/quotes/share", { companyId: COMPANY, calculationId: CALCULATION }),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.match(body.url, /^https:\/\/preview\.example\.test\/quote\.html\?t=[A-Za-z0-9_-]{40,60}$/);
  assert.equal(body.validDays, 7);
  const insert = db.writes.find((item) => item.sql.includes("INSERT INTO public_quote_links"));
  assert.ok(insert);
  assert.equal(insert.values[4], CALCULATION);
  assert.equal(insert.values[5], COMPANY);
  assert.equal(insert.values[6], USER.id);
  assert.notEqual(insert.values[1], new URL(body.url).searchParams.get("t"));
  assert.equal(insert.values[2], body.expiresAt);
  assert.match(insert.sql, /JOIN company_memberships/);
  assert.match(insert.sql, /m\.is_active = 1/);
  assert.match(insert.sql, /m\.role IN \('owner', 'administrator', 'manager'\)/);
});

test("administrator and manager can create public quote links", async () => {
  for (const role of ["administrator", "manager"]) {
    const db = makeDb({ role });
    const response = await shareQuote({
      request: postRequest("/api/quotes/share", { companyId: COMPANY, calculationId: CALCULATION }),
      env: { DB: db },
    });
    assert.equal(response.status, 201, `${role} should be allowed to share a quote`);
    assert.equal(db.writes.some((item) => item.sql.includes("INSERT INTO public_quote_links")), true);
  }
});

test("share fails closed when the manager role is removed before the conditional insert", async () => {
  // The initial authorization read succeeded, but the guarded INSERT observes
  // the membership change and therefore affects zero rows.
  const db = makeDb({ role: "manager", changes: 0 });
  const response = await shareQuote({
    request: postRequest("/api/quotes/share", { companyId: COMPANY, calculationId: CALCULATION }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.writes.some((item) => item.sql.includes("INSERT INTO public_quote_links")), true);
});

test("only owner, administrator and manager roles can create public quote links", async () => {
  const db = makeDb({ role: "executor" });
  const response = await shareQuote({
    request: postRequest("/api/quotes/share", { companyId: COMPANY, calculationId: CALCULATION }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.writes.some((item) => item.sql.includes("INSERT INTO public_quote_links")), false);
});

test("sharing rejects a calculation that does not belong to the requested company", async () => {
  const db = makeDb({ calculationExists: false });
  const response = await shareQuote({
    request: postRequest("/api/quotes/share", { companyId: COMPANY, calculationId: CALCULATION }),
    env: { DB: db },
  });
  assert.equal(response.status, 404);
  assert.equal(db.writes.some((item) => item.sql.includes("INSERT INTO public_quote_links")), false);
});

test("quote link expiry is clamped to the supported 90-day maximum", async () => {
  const before = Math.floor(Date.now() / 1000);
  const db = makeDb({ validDays: 365 });
  const response = await shareQuote({
    request: postRequest("/api/quotes/share", { companyId: COMPANY, calculationId: CALCULATION }),
    env: { DB: db },
  });
  const body = await response.json();
  assert.equal(response.status, 201);
  assert.equal(body.validDays, 90);
  assert.ok(body.expiresAt >= before + 90 * 86400);
  assert.ok(body.expiresAt <= Math.floor(Date.now() / 1000) + 90 * 86400);
});

test("public quote exposes the agreed amount and company contact but not the customer's phone", async () => {
  const db = makeDb();
  const response = await readPublicQuote({
    request: new Request("https://preview.example.test/api/quotes/public?t=" + "a".repeat(43)),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.quote.totalAmount, 5200);
  assert.equal(body.company.phone, "+79990000000");
  assert.deepEqual(body.client, { name: "Client Name", city: "Санкт-Петербург" });
  assert.equal(JSON.stringify(body).includes("clientPhone"), false);
});

test("public quote rejects malformed tokens before querying the database", async () => {
  const db = makeDb();
  for (const token of ["short", "a".repeat(42), "a".repeat(42) + "!", "a".repeat(44)]) {
    const response = await readPublicQuote({
      request: new Request("https://preview.example.test/api/quotes/public?t=" + encodeURIComponent(token)),
      env: { DB: db },
    });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "quote_not_found" });
  }
  assert.equal(db.writes.length, 0);
});

test("expired, revoked or unknown quote links return not found", async () => {
  const db = makeDb({ quote: null });
  const response = await readPublicQuote({
    request: new Request("https://preview.example.test/api/quotes/public?t=" + "b".repeat(43)),
    env: { DB: db },
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "quote_not_found" });
});

test("only company managers can list quote links", async () => {
  const db = makeDb({ role: "executor" });
  const response = await listQuoteLinks({
    request: new Request("https://preview.example.test/api/quotes?companyId=" + COMPANY, {
      headers: { Cookie: "__Host-ck_session=test-session" },
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
});

test("quote link revocation is company-scoped and manager-only", async () => {
  const db = makeDb();
  const response = await revokeQuote({
    request: postRequest("/api/quotes/revoke", { companyId: COMPANY, linkId: "link-1" }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, revoked: true });
  const update = db.writes.find((item) => item.sql.includes("UPDATE public_quote_links"));
  assert.deepEqual(update.values, ["link-1", COMPANY, USER.id]);
  assert.match(update.sql, /EXISTS/);
  assert.match(update.sql, /m\.is_active = 1/);
  assert.match(update.sql, /m\.role IN \('owner', 'administrator', 'manager'\)/);
});

test("revoking a link that is missing or belongs to another company is not reported as success", async () => {
  const db = makeDb({ changes: 0 });
  const response = await revokeQuote({
    request: postRequest("/api/quotes/revoke", { companyId: COMPANY, linkId: "foreign-link" }),
    env: { DB: db },
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "quote_link_not_found" });
});

test("executor cannot revoke a customer quote link", async () => {
  const db = makeDb({ role: "executor" });
  const response = await revokeQuote({
    request: postRequest("/api/quotes/revoke", { companyId: COMPANY, linkId: "link-1" }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.writes.some((item) => item.sql.includes("UPDATE public_quote_links")), false);
});


test("listing quote links rechecks active manager membership in the data query", async () => {
  const db = makeDb({ links: [{ id: "link-1" }] });
  const response = await listQuoteLinks({
    request: new Request("https://preview.example.test/api/quotes?companyId=" + COMPANY, {
      headers: { Cookie: "__Host-ck_session=test-session" },
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const query = db.reads.find(item => item.sql.includes("FROM public_quote_links q"));
  assert.ok(query);
  assert.match(query.sql, /actor_m\\.is_active = 1/);
  assert.match(query.sql, /actor_m\\.role IN \\('owner', 'administrator', 'manager'\\)/);
  assert.deepEqual(query.values, [COMPANY, USER.id]);
});
