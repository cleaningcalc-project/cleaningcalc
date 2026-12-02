import test from "node:test";
import assert from "node:assert/strict";
import { createDataAccess } from "../functions/_lib/data-access.js";

function fakeD1() {
  const calls = [];
  const db = {
    calls,
    prepare(sql) {
      const statement = {
        sql, params: [],
        bind(...params) { this.params = params; return this; },
        async first() { calls.push(["first", sql, this.params]); return { id: 7 }; },
        async all() { calls.push(["all", sql, this.params]); return { results: [{ id: 8 }] }; },
        async run() { calls.push(["run", sql, this.params]); return { success: true }; }
      };
      return statement;
    },
    async batch(statements) { calls.push(["batch", statements]); return [{ success: true }]; }
  };
  return db;
}

test("fetchOne forwards SQL and positional parameters", async () => {
  const db = fakeD1(), data = createDataAccess(db);
  assert.deepEqual(await data.fetchOne("SELECT * FROM t WHERE id=?", [7]), { id: 7 });
  assert.deepEqual(db.calls[0], ["first", "SELECT * FROM t WHERE id=?", [7]]);
});

test("fetchMany returns rows, not D1 result envelope", async () => {
  const db = fakeD1(), data = createDataAccess(db);
  assert.deepEqual(await data.fetchMany("SELECT * FROM t", []), [{ id: 8 }]);
});

test("execute forwards writes", async () => {
  const db = fakeD1(), data = createDataAccess(db);
  assert.deepEqual(await data.execute("DELETE FROM t WHERE id=?", [9]), { success: true });
  assert.equal(db.calls[0][0], "run");
});

test("executeBatch prepares every statement and delegates atomicity to adapter", async () => {
  const db = fakeD1(), data = createDataAccess(db);
  await data.executeBatch([
    { sql: "UPDATE t SET v=? WHERE id=?", params: ["x", 1] },
    { sql: "DELETE FROM t WHERE id=?", params: [2] }
  ]);
  assert.equal(db.calls[0][0], "batch");
  assert.equal(db.calls[0][1].length, 2);
  assert.deepEqual(db.calls[0][1][0].params, ["x", 1]);
});

test("rejects malformed dependencies and batches", async () => {
  assert.throws(() => createDataAccess({}), /D1-compatible/);
  const data = createDataAccess(fakeD1());
  await assert.rejects(data.executeBatch([{ sql: "SELECT 1", params: "bad" }]), /Batch/);
  await assert.rejects(data.fetchOne("SELECT 1", "bad"), /params/);
});
