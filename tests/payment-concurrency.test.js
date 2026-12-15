import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openSqliteD1Database } from "../server/d1-adapter.js";
import { createSession } from "../functions/api/_lib/auth.js";
import { onRequestPost as recordPayment } from "../functions/api/payments.js";
import { onRequestPost as reversePayment } from "../functions/api/payments/reverse.js";

const COMPANY = "company-concurrency";
const USER = "manager-concurrency";
const ORDER = "order-concurrency";
const PRICE = 100;

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "cleaningcalc-payment-race-"));
  const db = openSqliteD1Database(join(directory, "test.sqlite"));
  try {
    const migrations = resolve(process.cwd(), "migrations");
    const files = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort();
    for (const file of files) db.exec(await readFile(resolve(migrations, file), "utf8"));

    db.prepare("INSERT INTO companies (id, name) VALUES (?, ?)").bind(COMPANY, "Concurrency Test").run();
    db.prepare(
      "INSERT INTO users (id, email, password_hash, full_name, email_verified_at) VALUES (?, ?, ?, ?, unixepoch())"
    ).bind(USER, "manager-concurrency@example.test", "unused-test-hash", "Test Manager").run();
    db.prepare(
      "INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES (?, ?, 'manager', 1)"
    ).bind(COMPANY, USER).run();
    db.prepare(
      "INSERT INTO orders (id, company_id, created_by, status, price_amount) VALUES (?, ?, ?, 'new', ?)"
    ).bind(ORDER, COMPANY, USER, PRICE).run();

    const token = await createSession(db, USER);
    return { db, directory, token };
  } catch (error) {
    db.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function paymentRequest(token, amount, idempotencyKey) {
  return new Request("https://preview.example.test/api/payments", {
    method: "POST",
    headers: {
      Cookie: `__Host-ck_session=${token}`,
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      companyId: COMPANY,
      orderId: ORDER,
      amount,
      paymentMethod: "transfer",
      note: null,
      idempotencyKey,
    }),
  });
}

async function submit(db, token, amount, key) {
  return recordPayment({ request: paymentRequest(token, amount, key), env: { DB: db } });
}

function reversalRequest(token, paymentId, reason, idempotencyKey) {
  return new Request("https://preview.example.test/api/payments/reverse", {
    method: "POST",
    headers: {
      Cookie: `__Host-ck_session=${token}`,
      Origin: "https://preview.example.test",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ companyId: COMPANY, paymentId, reason, idempotencyKey }),
  });
}

async function submitReversal(db, token, paymentId, reason, key) {
  return reversePayment({
    request: reversalRequest(token, paymentId, reason, key),
    env: { DB: db },
  });
}

async function seedPayment(db, paymentId = "payment-to-reverse") {
  db.prepare(
    "INSERT INTO order_payments (id, company_id, order_id, received_by, amount, payment_method) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(paymentId, COMPANY, ORDER, USER, 70, "transfer").run();
}

test("concurrent distinct payment intents cannot over-collect an order balance", async () => {
  const { db, directory, token } = await setup();
  try {
    const responses = await Promise.all([
      submit(db, token, 70, "payment-race-request-0001"),
      submit(db, token, 70, "payment-race-request-0002"),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    assert.deepEqual(statuses, [201, 409]);

    const ledger = db.prepare(
      "SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM order_payments WHERE company_id = ? AND order_id = ?"
    ).bind(COMPANY, ORDER).first();
    assert.equal(ledger.count, 1);
    assert.equal(ledger.total, 70);
    assert.ok(ledger.total <= PRICE);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent retries of the same payment intent create exactly one ledger row", async () => {
  const { db, directory, token } = await setup();
  try {
    const responses = await Promise.all([
      submit(db, token, 70, "payment-race-replay-0001"),
      submit(db, token, 70, "payment-race-replay-0001"),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    assert.deepEqual(statuses, [200, 201]);

    const payloads = await Promise.all(responses.map((response) => response.clone().json()));
    assert.equal(payloads.filter((payload) => payload.replayed === false).length, 1);
    assert.equal(payloads.filter((payload) => payload.replayed === true).length, 1);

    const ledger = db.prepare(
      "SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM order_payments WHERE company_id = ? AND order_id = ?"
    ).bind(COMPANY, ORDER).first();
    assert.equal(ledger.count, 1);
    assert.equal(ledger.total, 70);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent retries of the same reversal create one immutable audit row", async () => {
  const { db, directory, token } = await setup();
  try {
    await seedPayment(db);
    const responses = await Promise.all([
      submitReversal(db, token, "payment-to-reverse", "Duplicate entry", "reversal-race-replay-0001"),
      submitReversal(db, token, "payment-to-reverse", "Duplicate entry", "reversal-race-replay-0001"),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 201]);
    const payloads = await Promise.all(responses.map((response) => response.clone().json()));
    assert.equal(payloads.filter((payload) => payload.replayed === false).length, 1);
    assert.equal(payloads.filter((payload) => payload.replayed === true).length, 1);
    assert.equal(db.prepare(
      "SELECT COUNT(*) AS count FROM order_payment_reversals WHERE company_id = ? AND payment_id = ?"
    ).bind(COMPANY, "payment-to-reverse").first().count, 1);
    assert.equal(db.prepare(
      "SELECT amount FROM order_payments WHERE company_id = ? AND id = ?"
    ).bind(COMPANY, "payment-to-reverse").first().amount, 70);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent distinct reversal intents cannot reverse one payment twice", async () => {
  const { db, directory, token } = await setup();
  try {
    await seedPayment(db);
    const responses = await Promise.all([
      submitReversal(db, token, "payment-to-reverse", "Duplicate entry", "reversal-race-distinct-0001"),
      submitReversal(db, token, "payment-to-reverse", "Duplicate entry", "reversal-race-distinct-0002"),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
    assert.equal(db.prepare(
      "SELECT COUNT(*) AS count FROM order_payment_reversals WHERE company_id = ? AND payment_id = ?"
    ).bind(COMPANY, "payment-to-reverse").first().count, 1);
    assert.equal(db.prepare(
      "SELECT amount FROM order_payments WHERE company_id = ? AND id = ?"
    ).bind(COMPANY, "payment-to-reverse").first().amount, 70);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
