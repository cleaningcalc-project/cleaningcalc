import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet, onRequestPost } from "../functions/api/payments.js";

const USER = { id: "owner-1", email: "owner@example.test", full_name: "Owner" };
const COMPANY = "company-1";
function makeDb({ role = "manager", changes = 1, assigned = true, existingPayment = null } = {}) {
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
          if (sql.includes("FROM company_memberships")) return { role };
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
    async batch(statements) { batches.push(statements); return [{ meta: { changes } }, { results: existingPayment ? [existingPayment] : [] }]; },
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
  assert.deepEqual(db.calls[2].values, [COMPANY, 1796083200, 1798761600]);
  assert.match(db.calls[3].sql, /WHERE p\.company_id = \? AND r\.id IS NULL GROUP BY/);
  assert.deepEqual(db.calls[3].values, [COMPANY, COMPANY]);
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
  assert.deepEqual(db.batches[0][0].boundValues().slice(1), [COMPANY, USER.id, 5000, "transfer", "Аванс", "payment-request-123456", "order-1", COMPANY, 5000]);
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
    companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate entry",
  }), env: { DB: db } });
  assert.equal(response.status, 201);
  assert.match(db.batches[0][0].sql, /INSERT INTO order_payment_reversals/);
  assert.match(db.batches[0][0].sql, /NOT EXISTS/);
});

test("payment reversal rejects missing reason", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb();
  const response = await reversePayment({ request: request("/api/payments/reverse", "POST", {
    companyId: COMPANY, paymentId: "payment-1", reason: "x",
  }), env: { DB: db } });
  assert.equal(response.status, 400);
  assert.equal(db.batches.length, 0);
});

test("payment reversal rejects duplicate or foreign payment without modifying original row", async () => {
  const { onRequestPost: reversePayment } = await import("../functions/api/payments/reverse.js");
  const db = makeDb({ changes: 0 });
  const response = await reversePayment({ request: request("/api/payments/reverse", "POST", {
    companyId: COMPANY, paymentId: "missing", reason: "Wrong amount",
  }), env: { DB: db } });
  assert.equal(response.status, 409);
  assert.match(db.batches[0][0].sql, /INSERT INTO order_payment_reversals/);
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
    companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate payment",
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
        companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate payment",
      }),
      env: { DB: db },
    });
    assert.equal(response.status, 201, `${role} should reverse a payment`);
    assert.equal(db.batches.length, 1);
  }

  const executorDb = makeDb({ role: "executor" });
  const denied = await reversePayment({
    request: request("/api/payments/reverse", "POST", {
      companyId: COMPANY, paymentId: "payment-1", reason: "Duplicate payment",
    }),
    env: { DB: executorDb },
  });
  assert.equal(denied.status, 403);
  assert.equal(executorDb.batches.length, 0);
});
