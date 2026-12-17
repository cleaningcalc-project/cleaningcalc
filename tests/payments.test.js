import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet, onRequestPost } from "../functions/api/payments.js";

const USER = { id: "owner-1", email: "owner@example.test", full_name: "Owner" };
const COMPANY = "company-1";
function makeDb({ role = "manager", membership = true, changes = 1, assigned = true, existingPayment = null, existingReversal = null, includeChangeMetadata = true } = {}) {
  const calls = [], batches = [];
  return {
    calls, batches,
    prepare(sql) {
      let values = [];
      const stmt = {
        sql,
        bind(...args) { values = args; return stmt; },
        boundValues() { return values; },
        async first() {
          calls.push({ sql, values });
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("SELECT role FROM company_memberships")) return membership ? { role } : null;
          if (sql.includes("FROM orders WHERE id = ?")) return assigned ? { id: "order-1" } : null;
          if (sql.includes("AS outstandingAmount")) return { outstandingAmount: 7000, outstandingOrders: 1 };
          if (sql.includes("AS receivedAmount")) return { receivedAmount: 12500, paymentCount: 2 };
          return null;
        },
        async all() { calls.push({ sql, values }); return { results: [{ id: "payment-1", amount: 5000 }] }; },
        async run() { calls.push({ sql, values }); return { success: true, meta: { changes: 1 } }; },
      };
      return stmt;
    },
    async batch(statements) {
      batches.push(statements);
      let lookup = existingPayment;
      if (!lookup && changes === 1 && statements[0]?.sql.includes("INSERT INTO order_payments")) {
        const [id, , receivedBy, amount, paymentMethod, note, , orderId] = statements[0].boundValues();
        lookup = { id, receivedBy, amount, paymentMethod, note, orderId };
      }
      if (statements[0]?.sql.includes("INSERT OR IGNORE INTO order_payment_reversals")) {
        const values = statements[0].boundValues();
        lookup = existingReversal || (changes === 1 ? {
          id: values[0], reversedBy: values[1], reason: values[2], paymentId: values[4],
        } : null);
      }
      return [includeChangeMetadata ? { meta: { changes } } : {}, { results: lookup ? [lookup] : [] }];
    },
  };
}
function request(path, method = "GET", body) {
  const headers = { Cookie: "__Host-ck_session=session", Origin: "https://preview.example.test" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request("https://preview.example.test" + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test("finance summary is scoped to company and selected calendar month", async () => {
  const db = makeDb();
  const response = await onRequestGet({ request: request("/api/payments?companyId=company-1&month=2026-12"), env: { DB: db } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.month, "2026-12");
  assert.equal(body.summary.receivedAmount, 12500);
  assert.equal(body.outstanding.outstandingAmount, 7000);
  assert.equal(body.payments.length, 1);
  assert.deepEqual(db.calls[2].values, [COMPANY, 1796083200, 1798761600, USER.id]);
  assert.match(db.calls[3].sql, /WHERE p\.company_id = \? AND r\.id IS NULL GROUP BY/);
  assert.deepEqual(db.calls[3].values, [COMPANY, COMPANY, USER.id]);
});

test("all finance aggregates exclude reversed ledger entries while history retains audit rows", async () => {
  const db = makeDb();
  const response = await onRequestGet({
    request: request("/api/payments?companyId=company-1&month=2026-12"),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const paymentQueries = db.calls.filter(call => call.sql.includes("order_payments"));
  assert.ok(paymentQueries.length >= 5, "summary, outstanding, history, balances and reports are queried");
  const [summary, outstanding, history, balances, employeeReport, orderReport] = paymentQueries;
  assert.match(summary.sql, /LEFT JOIN order_payment_reversals[\s\S]*r\.id IS NULL/);
  assert.match(outstanding.sql, /LEFT JOIN order_payment_reversals[\s\S]*r\.id IS NULL/);
  assert.match(history.sql, /r\.reason AS reversalReason[\s\S]*r\.reversed_at AS reversedAt/);
  assert.match(balances.sql, /CASE WHEN r\.id IS NULL THEN p\.amount ELSE 0 END/);
  assert.match(employeeReport.sql, /LEFT JOIN order_payment_reversals[\s\S]*r\.id IS NULL/);
  assert.match(orderReport.sql, /CASE WHEN r\.id IS NULL THEN p\.amount ELSE 0 END/);
});

test("finance summary rejects invalid month", async () => {
  const db = makeDb();
  const response = await onRequestGet({ request: request("/api/payments?companyId=company-1&month=2026-13"), env: { DB: db } });
  assert.equal(response.status, 400);
});

test("executor cannot view company financial data", async () => {
  const db = makeDb({ role: "executor" });
  const response = await onRequestGet({ request: request("/api/payments?companyId=company-1"), env: { DB: db } });
  assert.equal(response.status, 403);
});

test("executor cannot view payment history even for their currently assigned order", async () => {
  const db = makeDb({ role: "executor" });
  const response = await onRequestGet({ request: request("/api/payments?companyId=company-1&orderId=order-1"), env: { DB: db } });
  assert.equal(response.status, 403);
  assert.equal(db.calls.some(call => call.sql.includes("FROM order_payments p")), false);
});

test("manager can record a payment with an atomic outstanding-balance condition", async () => {
  const db = makeDb();
  const response = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 5000, paymentMethod: "transfer", note: "Аванс", idempotencyKey: "payment-request-123456",
  }), env: { DB: db } });
  assert.equal(response.status, 201);
  assert.equal(db.batches.length, 1);
  assert.match(db.batches[0][0].sql, /INSERT INTO order_payments/);
  assert.match(db.batches[0][0].sql, /SUM\(p.amount\)/);
  assert.match(db.batches[0][0].sql, /o\.status != 'cancelled'/);
  assert.match(db.batches[0][0].sql, /LEFT JOIN order_payment_reversals/);
  assert.match(db.batches[0][0].sql, /r\.id IS NULL/);
  assert.deepEqual(db.batches[0][0].boundValues().slice(1), [COMPANY, USER.id, 5000, "transfer", "Аванс", "payment-request-123456", "order-1", COMPANY, USER.id, 5000]);
});

test("idempotent payment lookup rechecks active management membership", async () => {
  const db = makeDb({ changes: 0, existingPayment: {
    id: "payment-existing", orderId: "order-1", amount: 5000,
    paymentMethod: "transfer", note: null, receivedBy: USER.id,
  } });
  const response = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 5000, paymentMethod: "transfer",
    idempotencyKey: "payment-request-replay-123",
  }), env: { DB: db } });
  assert.equal(response.status, 200);
  const lookup = db.batches[0][1];
  assert.match(lookup.sql, /EXISTS \(\s*SELECT 1 FROM company_memberships actor_m/);
  assert.match(lookup.sql, /actor_m\.is_active = 1/);
  assert.match(lookup.sql, /actor_m\.role IN \('owner', 'administrator', 'manager'\)/);
  assert.deepEqual(lookup.boundValues(), [COMPANY, "payment-request-replay-123", USER.id]);
});

test("a newly inserted payment is not incorrectly reported as an idempotent replay", async () => {
  const db = makeDb({ changes: 1, existingPayment: {
    id: "payment-new", orderId: "order-1", amount: 5000, paymentMethod: "transfer",
    note: "Аванс", receivedBy: USER.id,
  } });
  const response = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 5000, paymentMethod: "transfer",
    note: "Аванс", idempotencyKey: "payment-request-new-123",
  }), env: { DB: db } });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.payment.id, "payment-new");
  assert.equal(body.replayed, false);
});

test("payment insert fails closed when the database omits change metadata", async () => {
  const db = makeDb({ includeChangeMetadata: false, existingPayment: {
    id: "payment-ambiguous", orderId: "order-1", amount: 5000,
    paymentMethod: "transfer", note: null, receivedBy: USER.id,
  } });
  const response = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 5000, paymentMethod: "transfer",
    idempotencyKey: "payment-request-ambiguous",
  }), env: { DB: db } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "payment_write_unconfirmed" });
});

test("payment insert rejects impossible multi-row change metadata", async () => {
  const db = makeDb({ changes: 2, existingPayment: {
    id: "payment-ambiguous", orderId: "order-1", amount: 5000,
    paymentMethod: "transfer", note: null, receivedBy: USER.id,
  } });
  const response = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 5000, paymentMethod: "transfer",
    idempotencyKey: "payment-request-multirow",
  }), env: { DB: db } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "payment_write_unconfirmed" });
});

test("retrying the same payment key returns the original payment without a second write", async () => {
  const db = makeDb({ changes: 0, existingPayment: {
    id: "payment-original", orderId: "order-1", amount: 5000, paymentMethod: "transfer",
    note: "Аванс", receivedBy: USER.id,
  } });
  const response = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 5000, paymentMethod: "transfer",
    note: "Аванс", idempotencyKey: "payment-request-123456",
  }), env: { DB: db } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.payment.id, "payment-original");
  assert.equal(body.replayed, true);
});

test("payment insertion rechecks active management membership in the atomic write", async () => {
  const db = makeDb();
  const response = await onRequestPost({
    request: request("/api/payments", "POST", {
      companyId: COMPANY, orderId: "order-1", amount: 5000,
      paymentMethod: "transfer", note: "Аванс", idempotencyKey: "payment-request-123456",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  const insert = db.batches[0][0];
  assert.match(insert.sql, /EXISTS \(\s*SELECT 1 FROM company_memberships actor_m/);
  assert.match(insert.sql, /actor_m\.is_active = 1/);
  assert.match(insert.sql, /actor_m\.role IN \('owner', 'administrator', 'manager'\)/);
  assert.deepEqual(insert.boundValues().slice(-3), [COMPANY, USER.id, 5000]);
});

test("retrying a payment that was subsequently reversed never reports it as active", async () => {
  const db = makeDb({ changes: 0, existingPayment: {
    id: "payment-reversed", orderId: "order-1", amount: 5000,
    paymentMethod: "transfer", note: "Аванс", receivedBy: USER.id,
    reversedAt: 2000000000, reversalReason: "Duplicate payment",
  } });
  const response = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 5000, paymentMethod: "transfer",
    note: "Аванс", idempotencyKey: "payment-request-reversed-123",
  }), env: { DB: db } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: "payment_already_reversed",
    paymentId: "payment-reversed",
    reversalReason: "Duplicate payment",
  });
  assert.match(db.batches[0][1].sql, /LEFT JOIN order_payment_reversals/);
});

test("reusing a payment idempotency key with different details is rejected", async () => {
  const db = makeDb({ changes: 0, existingPayment: {
    id: "payment-original", orderId: "order-1", amount: 5000, paymentMethod: "transfer",
    note: "Аванс", receivedBy: USER.id,
  } });
  const response = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 4000, paymentMethod: "transfer",
    note: "Аванс", idempotencyKey: "payment-request-123456",
  }), env: { DB: db } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "idempotency_key_conflict" });
});

test("payment writes require a valid idempotency key", async () => {
  const db = makeDb();
  const response = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 100, paymentMethod: "cash",
  }), env: { DB: db } });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_idempotency_key" });
  assert.equal(db.batches.length, 0);
});

test("payment exceeding remaining balance is rejected", async () => {
  const db = makeDb({ changes: 0 });
  const response = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 5000, paymentMethod: "cash", idempotencyKey: "payment-request-123456",
  }), env: { DB: db } });
  assert.equal(response.status, 409);
});

test("invalid payment amount and method are rejected without writes", async () => {
  for (const body of [
    { companyId: COMPANY, orderId: "order-1", amount: 0, paymentMethod: "cash", idempotencyKey: "payment-request-123456" },
    { companyId: COMPANY, orderId: "order-1", amount: 100, paymentMethod: "crypto", idempotencyKey: "payment-request-123456" },
  ]) {
    const db = makeDb();
    const response = await onRequestPost({ request: request("/api/payments", "POST", body), env: { DB: db } });
    assert.equal(response.status, 400);
    assert.equal(db.batches.length, 0);
  }
});

test("payment writes require same-origin request", async () => {
  const db = makeDb();
  const req = new Request("https://preview.example.test/api/payments", {
    method: "POST", headers: { Cookie: "__Host-ck_session=session", "Content-Type": "application/json" },
    body: JSON.stringify({ companyId: COMPANY, orderId: "order-1", amount: 100, paymentMethod: "cash", idempotencyKey: "payment-request-123456" }),
  });
  const response = await onRequestPost({ request: req, env: { DB: db } });
  assert.equal(response.status, 403);
  assert.equal(db.batches.length, 0);
});


test("payment reversal requires a reason and writes an immutable audit row", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb();
  const response = await reversePayment({ request: request("/api/payments/reverse", "POST", {
    companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate entry", idempotencyKey: "reversal-request-123456",
  }), env: { DB: db } });
  assert.equal(response.status, 201);
  assert.match(db.batches[0][0].sql, /INSERT OR IGNORE INTO order_payment_reversals/);
  assert.match(db.batches[0][0].sql, /NOT EXISTS/);
});

test("payment reversal rejects missing reason", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb();
  const response = await reversePayment({ request: request("/api/payments/reverse", "POST", {
    companyId: COMPANY, paymentId: "payment-1", reason: "x", idempotencyKey: "reversal-request-123456",
  }), env: { DB: db } });
  assert.equal(response.status, 400);
  assert.equal(db.batches.length, 0);
});

test("payment reversal rejects duplicate or foreign payment without modifying original row", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb({ changes: 0 });
  const response = await reversePayment({ request: request("/api/payments/reverse", "POST", {
    companyId: COMPANY, paymentId: "missing", reason: "Wrong amount", idempotencyKey: "reversal-request-123456",
  }), env: { DB: db } });
  assert.equal(response.status, 409);
  assert.match(db.batches[0][0].sql, /INSERT OR IGNORE INTO order_payment_reversals/);
});

test("payment reversal rechecks active management membership in its atomic insert", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb();
  const response = await reversePayment({
    request: request("/api/payments/reverse", "POST", {
      companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate payment", idempotencyKey: "reversal-request-123456",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 201);
  const insert = db.batches[0][0];
  assert.match(insert.sql, /EXISTS \(\s*SELECT 1 FROM company_memberships actor_membership/);
  assert.match(insert.sql, /actor_membership\.is_active = 1/);
  assert.match(insert.sql, /actor_membership\.role = \?/);
  assert.deepEqual(insert.boundValues().slice(-2), [USER.id, "manager"]);
});

test("executors cannot record or reverse company payments", async () => {
  const db = makeDb({ role: "executor" });
  const create = await onRequestPost({ request: request("/api/payments", "POST", {
    companyId: COMPANY, orderId: "order-1", amount: 1000, paymentMethod: "cash",
    idempotencyKey: "executor-payment-request-123",
  }), env: { DB: db } });
  assert.equal(create.status, 403);
  assert.equal(db.batches.length, 0, "executor payment attempt must not write");

  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const reverse = await reversePayment({ request: request("/api/payments/reverse", "POST", {
    companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate payment", idempotencyKey: "reversal-request-123456",
  }), env: { DB: db } });
  assert.equal(reverse.status, 403);
  assert.equal(db.batches.length, 0, "executor reversal attempt must not write");
});

test("all management roles may record company payments", async () => {
  for (const role of ["owner", "administrator", "manager"]) {
    const db = makeDb({ role });
    const response = await onRequestPost({ request: request("/api/payments", "POST", {
      companyId: COMPANY, orderId: "order-1", amount: 1000, paymentMethod: "cash",
      idempotencyKey: `role-payment-request-${role}-123`,
    }), env: { DB: db } });
    assert.equal(response.status, 201, `${role} should be able to record payments`);
    assert.equal(db.batches.length, 1);
  }
});

test("owner, administrator and manager can read company finance summaries", async () => {
  for (const role of ["owner", "administrator", "manager"]) {
    const db = makeDb({ role });
    const response = await onRequestGet({
      request: request("/api/payments?companyId=company-1&month=2026-12"),
      env: { DB: db },
    });
    assert.equal(response.status, 200, `${role} should read company finance`);
  }
});

test("only management roles may reverse a payment", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  for (const role of ["owner", "administrator", "manager"]) {
    const db = makeDb({ role });
    const response = await reversePayment({
      request: request("/api/payments/reverse", "POST", {
        companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate payment", idempotencyKey: "reversal-request-123456",
      }),
      env: { DB: db },
    });
    assert.equal(response.status, 201, `${role} should reverse a payment`);
    assert.equal(db.batches.length, 1);
  }

  const executorDb = makeDb({ role: "executor" });
  const denied = await reversePayment({
    request: request("/api/payments/reverse", "POST", {
      companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate payment", idempotencyKey: "reversal-request-123456",
    }),
    env: { DB: executorDb },
  });
  assert.equal(denied.status, 403);
  assert.equal(executorDb.batches.length, 0);
});

test("finance endpoints reject missing database and unauthenticated requests", async () => {
  const unavailableGet = await onRequestGet({
    request: request("/api/payments?companyId=company-1"),
    env: {},
  });
  assert.equal(unavailableGet.status, 503);

  const unavailablePost = await onRequestPost({
    request: request("/api/payments", "POST", {
      companyId: COMPANY, orderId: "order-1", amount: 100,
      paymentMethod: "cash", idempotencyKey: "payment-request-123456",
    }),
    env: {},
  });
  assert.equal(unavailablePost.status, 503);

  const unauthenticatedDb = {
    prepare(sql) {
      const statement = {
        bind() { return statement; },
        async first() { return null; },
      };
      return statement;
    },
  };
  const get = await onRequestGet({
    request: request("/api/payments?companyId=company-1"),
    env: { DB: unauthenticatedDb },
  });
  assert.equal(get.status, 401);

  const post = await onRequestPost({
    request: request("/api/payments", "POST", {
      companyId: COMPANY, orderId: "order-1", amount: 100,
      paymentMethod: "cash", idempotencyKey: "payment-request-123456",
    }),
    env: { DB: unauthenticatedDb },
  });
  assert.equal(post.status, 401);
});

test("inactive or foreign company membership cannot read or write finance data", async () => {
  const getDb = makeDb({ membership: false });
  const get = await onRequestGet({
    request: request("/api/payments?companyId=company-1"),
    env: { DB: getDb },
  });
  assert.equal(get.status, 403);
  assert.equal(getDb.calls.some(call => call.sql.includes("FROM order_payments p")), false);

  const postDb = makeDb({ membership: false });
  const post = await onRequestPost({
    request: request("/api/payments", "POST", {
      companyId: COMPANY, orderId: "order-1", amount: 100,
      paymentMethod: "cash", idempotencyKey: "payment-request-123456",
    }),
    env: { DB: postDb },
  });
  assert.equal(post.status, 403);
  assert.equal(postDb.batches.length, 0);
});

test("finance query rejects malformed company, order and month inputs", async () => {
  for (const path of [
    "/api/payments?companyId=" + "x".repeat(65),
    "/api/payments?companyId=company-1&orderId=" + "x".repeat(65),
    "/api/payments?companyId=company-1&month=2026-00",
    "/api/payments?companyId=company-1&month=2026-13",
  ]) {
    const db = makeDb();
    const response = await onRequestGet({ request: request(path), env: { DB: db } });
    assert.equal(response.status, 400, path);
    assert.equal(db.calls.some(call => call.sql.includes("FROM order_payments p")), false);
  }
});

test("payment reversal rejects missing database, unauthenticated users and inactive memberships", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const payload = { companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate payment", idempotencyKey: "reversal-request-123456" };
  const unavailable = await reversePayment({
    request: request("/api/payments/reverse", "POST", payload),
    env: {},
  });
  assert.equal(unavailable.status, 503);

  const unauthenticatedDb = {
    prepare(sql) {
      const statement = {
        bind() { return statement; },
        async first() { return null; },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
      return statement;
    },
  };
  const unauthenticated = await reversePayment({
    request: request("/api/payments/reverse", "POST", payload),
    env: { DB: unauthenticatedDb },
  });
  assert.equal(unauthenticated.status, 401);

  const inactiveDb = makeDb({ membership: false });
  const forbidden = await reversePayment({
    request: request("/api/payments/reverse", "POST", payload),
    env: { DB: inactiveDb },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(inactiveDb.batches.length, 0);
});

test("payment reversal validates identifiers and reason before writing", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  for (const body of [
    { companyId: "", paymentId: "payment-1", reason: "Valid reason", idempotencyKey: "reversal-request-123456" },
    { companyId: COMPANY, paymentId: "x".repeat(65), reason: "Valid reason", idempotencyKey: "reversal-request-123456" },
    { companyId: COMPANY, paymentId: "payment-1", reason: "  ", idempotencyKey: "reversal-request-123456" },
    { companyId: COMPANY, paymentId: "payment-1", reason: "x".repeat(501), idempotencyKey: "reversal-request-123456" },
  ]) {
    const db = makeDb();
    const response = await reversePayment({
      request: request("/api/payments/reverse", "POST", body),
      env: { DB: db },
    });
    assert.equal(response.status, 400);
    assert.equal(db.batches.length, 0);
  }
});

test("payment reversal rejects cross-origin requests before writing", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb();
  const crossOrigin = new Request("https://preview.example.test/api/payments/reverse", {
    method: "POST",
    headers: {
      Origin: "https://attacker.example",
      Cookie: "__Host-ck_session=session",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate payment", idempotencyKey: "reversal-request-123456" }),
  });
  const response = await reversePayment({ request: crossOrigin, env: { DB: db } });
  assert.equal(response.status, 403);
  assert.equal(db.batches.length, 0);
});


test("finance month rejects years that JavaScript Date.UTC silently remaps", async () => {
  for (const month of ["0000-01", "0001-12", "0099-06"]) {
    const db = makeDb();
    const response = await onRequestGet({
      request: request(`/api/payments?companyId=company-1&month=${month}`),
      env: { DB: db },
    });
    assert.equal(response.status, 400, month);
    assert.equal(db.calls.some(call => call.sql.includes("FROM order_payments p")), false);
  }
});

test("unknown membership roles cannot read finance, record payments or reverse payments", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const getDb = makeDb({ role: "unexpected-role" });
  const get = await onRequestGet({
    request: request("/api/payments?companyId=company-1"),
    env: { DB: getDb },
  });
  assert.equal(get.status, 403);
  assert.equal(getDb.calls.some(call => call.sql.includes("FROM order_payments p")), false);

  const postDb = makeDb({ role: "unexpected-role" });
  const post = await onRequestPost({
    request: request("/api/payments", "POST", {
      companyId: COMPANY, orderId: "order-1", amount: 100,
      paymentMethod: "cash", idempotencyKey: "unknown-role-payment-123",
    }),
    env: { DB: postDb },
  });
  assert.equal(post.status, 403);
  assert.equal(postDb.batches.length, 0);

  const reverseDb = makeDb({ role: "unexpected-role" });
  const reverse = await reversePayment({
    request: request("/api/payments/reverse", "POST", {
      companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate payment", idempotencyKey: "reversal-request-123456",
    }),
    env: { DB: reverseDb },
  });
  assert.equal(reverse.status, 403);
  assert.equal(reverseDb.batches.length, 0);
});


test("payment reversal fails closed when the database does not confirm one inserted row", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb();
  db.batch = async () => [{}];
  const response = await reversePayment({
    request: request("/api/payments/reverse", "POST", {
      companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate entry", idempotencyKey: "reversal-request-123456",
    }),
    env: { DB: db },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "reversal_write_unconfirmed" });
});


test("every finance report read rechecks active management membership in its own SQL query", async () => {
  const db = makeDb();
  const response = await onRequestGet({ request: request("/api/payments?companyId=company-1&month=2026-12"), env: { DB: db } });
  assert.equal(response.status, 200);
  const reportQueries = db.calls.filter(call => /FROM (order_payments|orders) /.test(call.sql) && !call.sql.includes("SELECT role FROM company_memberships"));
  assert.equal(reportQueries.length, 6);
  for (const query of reportQueries) {
    assert.match(query.sql, /EXISTS \(SELECT 1 FROM company_memberships actor_m/);
    assert.match(query.sql, /actor_m\.is_active = 1/);
    assert.match(query.sql, /actor_m\.role IN \('owner', 'administrator', 'manager'\)/);
    assert.ok(query.values.includes(USER.id), "each report query binds the current actor");
  }
});


test("retrying a reversal with the same idempotency key returns the original reversal", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb({ changes: 0, existingReversal: {
    id: "reversal-original", paymentId: "payment-1", reversedBy: USER.id, reason: "Duplicate entry",
  } });
  const response = await reversePayment({ request: request("/api/payments/reverse", "POST", {
    companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate entry",
    idempotencyKey: "reversal-request-123456",
  }), env: { DB: db } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true, reversal: { id: "reversal-original", paymentId: "payment-1" }, replayed: true,
  });
  assert.equal(db.batches.length, 1);
});

test("reusing a reversal idempotency key for different details is rejected", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb({ changes: 0, existingReversal: {
    id: "reversal-original", paymentId: "payment-1", reversedBy: USER.id, reason: "Duplicate entry",
  } });
  const response = await reversePayment({ request: request("/api/payments/reverse", "POST", {
    companyId: COMPANY, paymentId: "payment-2", reason: "Duplicate entry",
    idempotencyKey: "reversal-request-123456",
  }), env: { DB: db } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "idempotency_key_conflict" });
});

test("payment reversal rejects missing idempotency key", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb();
  const response = await reversePayment({ request: request("/api/payments/reverse", "POST", {
    companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate entry",
  }), env: { DB: db } });
  assert.equal(response.status, 400);
  assert.equal(db.batches.length, 0);
});


for (const reverse of [false, true]) {
  const operation = reverse ? "reversal" : "payment";
  for (const changes of [null, true, "1", 2, undefined, 1]) {
    test(operation + " rejects ambiguous write with changes=" + JSON.stringify(changes), async () => {
      const handler = reverse ? (await import("../functions/api/payments/reverse.js")).onRequestPost : onRequestPost;
      const db = makeDb();
      const row = reverse
        ? { id: "rev", paymentId: "payment-1", reversedBy: USER.id, reason: "Duplicate entry" }
        : { id: "pay", orderId: "order-1", amount: 5000, paymentMethod: "cash", receivedBy: USER.id, note: null };
      db.batch = async () => [{ meta: { changes } }, { results: changes === 1 ? [] : [row] }];
      const body = reverse ? { paymentId: "payment-1", reason: "Duplicate entry" }
        : { orderId: "order-1", amount: 5000, paymentMethod: "cash" };
      const response = await handler({ request: request(reverse ? "/api/payments/reverse" : "/api/payments", "POST", {
        companyId: COMPANY, idempotencyKey: "ambiguous-write-123456", ...body,
      }), env: { DB: db } });
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { error: operation + "_write_unconfirmed" });
    });
  }
}

test("payment pages keep equal timestamps in stable order and retain order scope", async () => {
  const db = makeDb();
  const prepare = db.prepare;
  db.prepare = sql => {
    const stmt = prepare(sql);
    if (sql.includes("AS reversalReason")) stmt.all = async () => ({
      results: Array.from({length:101}, (_, i) => ({id:"pay-"+(999-i), paidAt:1800000000}))
    });
    return stmt;
  };
  const path = "/api/payments?companyId=company-1&orderId=order-1";
  const first = await (await onRequestGet({request:request(path),env:{DB:db}})).json();
  assert.equal(first.payments.length,100);
  assert.equal(first.nextPaymentCursor,"1800000000:pay-900");
  const next = makeDb();
  const page = await (await onRequestGet({request:request(path+"&paymentCursor="+first.nextPaymentCursor),env:{DB:next}})).json();
  assert.equal(page.nextPaymentCursor,null);
  assert.equal(page.summary,undefined);
  const query = next.calls.find(x=>x.sql.includes("AS reversalReason"));
  assert.match(query.sql,/ORDER BY p.paid_at DESC, p.id DESC LIMIT 101/);
  assert.deepEqual(query.values.slice(0,4),[COMPANY,"order-1","order-1",1]);
  assert.deepEqual(query.values.slice(-3),[USER.id,1800000000,"pay-900"]);
  for(const [role,cursor,status] of [["manager","bad",400],["executor",first.nextPaymentCursor,403]]){
    const res=await onRequestGet({request:request(path+"&paymentCursor="+cursor),env:{DB:makeDb({role})}});
    assert.equal(res.status,status);
  }
});

test("ledger filters bind literal Cyrillic patterns before the page cursor", async () => {
  const db=makeDb();
  const req=request("/api/payments?companyId=company-1&method=card&state=reversed&listOnly=1&paymentCursor=100:abc");
  req.headers.set("X-Payment-Search",encodeURIComponent("Ёж*"));
  const res=await onRequestGet({request:req,env:{DB:db}});
  assert.equal(res.status,200);
  const query=db.calls.find(x=>x.sql.includes("AS reversalReason"));
  assert.match(query.sql,/p.payment_method = \? AND r.id IS NOT NULL/);
  assert.match(query.sql,/c.name GLOB \? OR u.full_name GLOB \? OR p.note GLOB \? OR r.reason GLOB \?/);
  assert.deepEqual(query.values.slice(-7),["card",...Array(4).fill("*[еЕёЁ][жЖ][*]*"),100,"abc"]);
  assert.equal((await res.json()).summary,undefined);
  for(const [suffix,term] of [["&method=unknown",""],["&state=bad",""],["","%zz"],["","a".repeat(101)]]) {
    const bad=request("/api/payments?companyId=company-1"+suffix);
    bad.headers.set("X-Payment-Search",term);
    assert.equal((await onRequestGet({request:bad,env:{DB:makeDb()}})).status,400);
  }
});

test("ledger totals cover all matches, split reversals and exclude other companies", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(`
    CREATE TABLE orders(id,company_id,price_amount,customer_id);
    CREATE TABLE customers(id,company_id,name);
    CREATE TABLE users(id,full_name);
    CREATE TABLE company_memberships(company_id,user_id,is_active,role);
    CREATE TABLE order_payments(id,company_id,order_id,amount,payment_method,note,paid_at,received_by);
    CREATE TABLE order_payment_reversals(id,company_id,payment_id,reason,reversed_at);
    INSERT INTO company_memberships VALUES('company-1','owner-1',1,'manager');
    INSERT INTO orders VALUES('a','company-1',5000,1),('a','other',5000,1);
    INSERT INTO order_payments VALUES
      ('x','other','a',999,'card','',1796083200,'owner-1'),
      ('y','company-1','a',999,'cash','',1796083200,'owner-1'),
      ('z','company-1','a',999,'card','',1796083199,'owner-1');
    INSERT INTO order_payment_reversals VALUES('r','company-1','p000','Ошибка',1796083210);
  `);
  const add=sql.prepare("INSERT INTO order_payments VALUES(?,'company-1','a',10,'card','',1796083200,'owner-1')");
  for(let i=0;i<105;i++)add.run("p"+String(i).padStart(3,"0"));
  const db=makeDb(),prepare=db.prepare;
  db.prepare=query=>query.includes("AS reversalReason")
    ? {bind:(...args)=>({all:()=>({results:sql.prepare(query).all(...args)})})}
    : prepare(query);
  const get=async params=>(await onRequestGet({
    request:request("/api/payments?companyId=company-1&month=2026-12&listOnly=1&"+params),env:{DB:db}
  })).json();
  const first=await get("method=card");
  assert.equal(first.payments.length,100);
  assert.deepEqual(first.ledgerTotals,{count:105,received:1040,reversedCount:1,reversed:10});
  assert.equal(first.payments[0].matchCount,undefined);
  const next=await get("method=card&paymentCursor="+first.nextPaymentCursor);
  assert.equal(next.payments.length,5);
  assert.equal(next.ledgerTotals,undefined);
  assert.deepEqual((await get("method=card&state=reversed")).ledgerTotals,{count:1,received:0,reversedCount:1,reversed:10});
  assert.deepEqual((await get("method=transfer")).ledgerTotals,{count:0,received:0,reversedCount:0,reversed:0});
});

test("order balances page through tied dates and isolate unpaid orders", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const sql=new DatabaseSync(":memory:");
  t.after(()=>sql.close());
  sql.exec(`
    CREATE TABLE orders(id,company_id,status,price_amount,created_at,customer_id,assigned_to);
    CREATE TABLE customers(id,company_id,name);
    CREATE TABLE users(id,full_name);
    CREATE TABLE company_memberships(company_id,user_id,is_active,role);
    CREATE TABLE order_payments(id,company_id,order_id,amount);
    CREATE TABLE order_payment_reversals(id,company_id,payment_id);
    INSERT INTO company_memberships VALUES('company-1','owner-1',1,'manager');
    INSERT INTO orders VALUES('foreign','other','new',100,20,1,NULL),('void','company-1','cancelled',100,20,1,NULL);
    INSERT INTO order_payments VALUES('a','company-1','o000',100),('b','company-1','o001',100),('c','company-1','o002',40);
    INSERT INTO order_payment_reversals VALUES('r','company-1','b');
  `);
  sql.exec("ALTER TABLE orders ADD COLUMN address TEXT");
  const add=sql.prepare("INSERT INTO orders VALUES(?,'company-1','new',100,10,1,NULL,'Озёрная 5')");
  for(let i=0;i<105;i++)add.run("o"+String(i).padStart(3,"0"));
  const db=makeDb(),prepare=db.prepare;
  db.prepare=query=>query.includes("AS executorName")?
    {bind:(...args)=>({all:()=>({results:sql.prepare(query).all(...args)})})}:prepare(query);
  const get=(suffix,DB=db)=>onRequestGet({request:request("/api/payments?companyId=company-1&reportOnly=1&onlyDue=1"+suffix),env:{DB}});
  const first=await (await get("")).json();
  assert.equal(first.orderReport.length,100);
  assert.equal(first.nextReportCursor,"10:o005");
  assert.deepEqual(first.reportTotals,{count:104,balance:10360});
  sql.exec(`INSERT INTO customers VALUES(1,'company-1','Семён');
    INSERT INTO users VALUES('owner-1','Дарья');
    UPDATE orders SET assigned_to='owner-1' WHERE id='o002'`);
  async function search(text){
    const req=request("/api/payments?companyId=company-1&reportOnly=1&onlyDue=1");
    req.headers.set("X-Report-Search",encodeURIComponent(text));
    return onRequestGet({request:req,env:{DB:db}});
  }
  for(const term of ['озерная','СЕМЕН'])assert.deepEqual((await (await search(term)).json()).reportTotals,first.reportTotals);
  assert.deepEqual((await (await search('дарья')).json()).reportTotals,{count:1,balance:60});
  assert.deepEqual((await (await search('*')).json()).reportTotals,{count:0,balance:0});
  assert.equal((await search("а".repeat(101))).status,400);
  const rest=await (await get("&reportCursor="+first.nextReportCursor)).json();
  assert.equal(rest.nextReportCursor,null);
  assert.deepEqual(rest.orderReport.map(o=>[o.orderId,o.balanceAmount]),[["o004",100],["o003",100],["o002",60],["o001",100]]);
  sql.exec(`UPDATE orders SET status='completed', customer_id='exact' WHERE id IN ('o001','o002','o000');
    INSERT INTO customers VALUES('exact','company-1','Семён');`);
  const scoped=async suffix=>(await onRequestGet({request:request("/api/payments?companyId=company-1&reportOnly=1"+suffix),env:{DB:db}})).json();
  assert.deepEqual((await scoped("&reportCustomer=exact&reportStatus=completed")).reportTotals,{count:3,balance:160});
  assert.deepEqual((await scoped("&reportPayment=partial&reportCustomer=exact")).reportTotals,{count:1,balance:60});
  assert.deepEqual((await scoped("&reportStatus=completed&reportPayment=unpaid")).reportTotals,{count:1,balance:100});
  assert.deepEqual((await scoped("&reportPayment=paid")).reportTotals,{count:1,balance:0});
  assert.equal((await scoped("&reportCustomer=missing")).orderReport.length,0);
  assert.equal((await get("&reportStatus=invalid")).status,400);
  assert.equal((await get("&reportPayment=bad")).status,400);
  assert.equal((await get("&reportCursor=bad")).status,400);
  assert.equal((await get("",makeDb({role:"executor"}))).status,403);
});
