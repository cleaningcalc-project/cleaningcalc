import assert from "node:assert/strict";
import { test } from "node:test";
import { rateLimit } from "../functions/api/_lib/auth.js";

function fakeDb() {
  const buckets = new Map();
  const statements = [];
  return {
    buckets, statements,
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async run() {
          statements.push({ sql, values });
          if (sql.includes("INSERT INTO auth_rate_limits")) {
            const [key, now, cutoff, resetAt] = values;
            const old = buckets.get(key);
            if (!old) buckets.set(key, { attempts: 1, started: now });
            else if (old.started <= cutoff) buckets.set(key, { attempts: 1, started: resetAt });
            else old.attempts += 1;
          }
          if (sql.includes("DELETE FROM auth_rate_limits")) {
            const cutoff = values[0];
            for (const [key, value] of buckets) if (value.started < cutoff) buckets.delete(key);
          }
          return { success: true };
        },
        async first() {
          const [key] = values;
          const row = buckets.get(key);
          return row ? { attempts: row.attempts } : null;
        },
      };
      return statement;
    },
  };
}

function request(ip = "203.0.113.10") {
  return new Request("https://preview.example.test/api/write", {
    headers: { "CF-Connecting-IP": ip },
  });
}

test("write limit counts attempts for the same company user identity", async () => {
  const db = fakeDb();
  const identity = "company:company-1:user:user-1";
  assert.equal(await rateLimit(db, request(), "payments-write", 2, 900, identity), true);
  assert.equal(await rateLimit(db, request(), "payments-write", 2, 900, identity), true);
  assert.equal(await rateLimit(db, request(), "payments-write", 2, 900, identity), false);
});

test("write limits are isolated by company and user", async () => {
  const db = fakeDb();
  assert.equal(await rateLimit(db, request(), "orders-write", 1, 900, "company:a:user:1"), true);
  assert.equal(await rateLimit(db, request(), "orders-write", 1, 900, "company:b:user:1"), true);
  assert.equal(await rateLimit(db, request(), "orders-write", 1, 900, "company:a:user:2"), true);
});

test("stale identity buckets are cleaned up", async () => {
  const db = fakeDb();
  db.buckets.set("stale", { attempts: 100, started: 1 });
  await rateLimit(db, request(), "orders-write", 60, 900, "company:a:user:1");
  assert.equal(db.buckets.has("stale"), false);
  assert.ok(db.statements.some((item) => item.sql.includes("DELETE FROM auth_rate_limits")));
});
