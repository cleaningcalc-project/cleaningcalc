import assert from "node:assert/strict";
import test from "node:test";
import { createPostgresD1Adapter, translateSqliteSql } from "../functions/_lib/postgres-d1-adapter.js";

test("translates SQLite placeholders without changing quoted question marks", () => {
  const sql = "SELECT '?' AS literal, value FROM sample WHERE a=? AND b='x?y' -- ? ignored\nAND c=?";
  assert.equal(
    translateSqliteSql(sql),
    "SELECT '?' AS literal, value FROM sample WHERE a=$1 AND b='x?y' -- ? ignored\nAND c=$2"
  );
});

test("translates the SQLite date and collation expressions used by the API", () => {
  assert.equal(
    translateSqliteSql("SELECT * FROM sessions WHERE expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND user_id=? COLLATE NOCASE"),
    "SELECT * FROM sessions WHERE expires_at > CURRENT_TIMESTAMP AND user_id=$1"
  );
  assert.equal(
    translateSqliteSql("INSERT INTO sessions(expires_at) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 days'))"),
    "INSERT INTO sessions(expires_at) VALUES (CURRENT_TIMESTAMP + INTERVAL '30 days')"
  );
  assert.match(translateSqliteSql("SELECT unixepoch()"), /EXTRACT\(EPOCH FROM CURRENT_TIMESTAMP\)/);
  assert.throws(() => translateSqliteSql("SELECT strftime('%s','now')"), /Unsupported SQLite date function/);
});

function fakePool({ failAt } = {}) {
  const calls = [];
  let queryCount = 0;
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      queryCount++;
      if (failAt === queryCount) throw new Error("simulated database failure");
      if (sql.startsWith("SELECT")) return { rows: [{ id: "row-1" }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  return {
    calls,
    async query(sql, values) {
      calls.push({ sql, values });
      return sql.startsWith("SELECT")
        ? { rows: [{ id: "row-1", email: "test@example.test" }], rowCount: 1 }
        : { rows: [], rowCount: 1 };
    },
    async connect() { return client; }
  };
}

test("D1-shaped first, all and run return expected shapes", async () => {
  const pool = fakePool();
  const db = createPostgresD1Adapter(pool);
  const first = await db.prepare("SELECT id FROM users WHERE email=?").bind("test@example.test").first();
  assert.equal(first.id, "row-1");
  const all = await db.prepare("SELECT id FROM users").all();
  assert.equal(all.results.length, 1);
  const run = await db.prepare("UPDATE users SET status=? WHERE id=?").bind("active", "u1").run();
  assert.equal(run.meta.changes, 1);
});

test("batch commits all statements in one transaction and returns D1 change counts", async () => {
  const pool = fakePool();
  const db = createPostgresD1Adapter(pool);
  const results = await db.batch([
    db.prepare("INSERT INTO users(id) VALUES (?)").bind("u1"),
    db.prepare("UPDATE users SET status=? WHERE id=?").bind("active", "u1")
  ]);
  assert.deepEqual(pool.calls.map(call => call.sql), [
    "BEGIN",
    "INSERT INTO users(id) VALUES ($1)",
    "UPDATE users SET status=$1 WHERE id=$2",
    "COMMIT",
    "RELEASE"
  ]);
  assert.equal(results.length, 2);
  assert.equal(results[0].meta.changes, 1);
});

test("batch rolls back and releases its connection after a statement failure", async () => {
  const pool = fakePool({ failAt: 3 });
  const db = createPostgresD1Adapter(pool);
  await assert.rejects(() => db.batch([
    db.prepare("INSERT INTO users(id) VALUES (?)").bind("u1"),
    db.prepare("UPDATE users SET status=? WHERE id=?").bind("active", "u1")
  ]), /simulated database failure/);
  assert.deepEqual(pool.calls.map(call => call.sql), [
    "BEGIN",
    "INSERT INTO users(id) VALUES ($1)",
    "UPDATE users SET status=$1 WHERE id=$2",
    "ROLLBACK",
    "RELEASE"
  ]);
});

test("maps PostgreSQL duplicate user-email violations to the existing API error contract", async () => {
  const duplicate = Object.assign(new Error("duplicate key"), {
    code: "23505",
    constraint: "users_email_lower_unique"
  });
  const pool = {
    async query() { throw duplicate; },
    async connect() { throw new Error("not used"); }
  };
  const db = createPostgresD1Adapter(pool);
  await assert.rejects(
    () => db.prepare("INSERT INTO users(email) VALUES (?)").bind("same@example.test").run(),
    /UNIQUE constraint failed: users.email/
  );
});