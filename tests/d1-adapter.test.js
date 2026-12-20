import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { openSqliteD1Database } from "../server/d1-adapter.js";

test("D1 adapter supports bind, first, all and run result metadata", () => {
  const db = openSqliteD1Database();
  try {
    db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
    const inserted = db.prepare("INSERT INTO sample (label) VALUES (?)").bind("alpha").run();
    assert.equal(inserted.success, true);
    assert.equal(inserted.meta.changes, 1);
    assert.equal(typeof inserted.meta.last_row_id, "number");
    assert.deepEqual(db.prepare("SELECT id, label FROM sample WHERE label = ?").bind("alpha").first(), {
      id: 1,
      label: "alpha",
    });
    assert.equal(db.prepare("SELECT label FROM sample WHERE id = ?").bind(99).first("label"), null);
    assert.deepEqual(db.prepare("SELECT label FROM sample ORDER BY id").all().results, [{ label: "alpha" }]);
  } finally {
    db.close();
  }
});

test("D1 batch is atomic and rolls back every statement on failure", () => {
  const db = openSqliteD1Database();
  try {
    db.exec("CREATE TABLE unique_values (value TEXT UNIQUE NOT NULL)");
    const insert = (value) => db.prepare("INSERT INTO unique_values (value) VALUES (?)").bind(value);
    assert.throws(() => db.batch([insert("first"), insert("first")]));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM unique_values").first().count, 0);
    const results = db.batch([insert("first"), insert("second")]);
    assert.equal(results.length, 2);
    assert.equal(results[0].meta.changes, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM unique_values").first().count, 2);
  } finally {
    db.close();
  }
});

test("D1 batch preserves SQLite changes() guards and foreign keys", () => {
  const db = openSqliteD1Database();
  try {
    db.exec("CREATE TABLE parents (id TEXT PRIMARY KEY); CREATE TABLE children (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES parents(id)); CREATE TABLE audit (id INTEGER PRIMARY KEY, note TEXT)");
    const results = db.batch([
      db.prepare("INSERT INTO parents (id) VALUES (?)").bind("p1"),
      db.prepare("INSERT INTO audit (note) SELECT ? WHERE changes() = 1").bind("parent-created"),
    ]);
    assert.equal(results[1].meta.changes, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit").first().count, 1);
    assert.throws(() => db.prepare("INSERT INTO children (id, parent_id) VALUES (?, ?)").bind("c1", "missing").run());
  } finally {
    db.close();
  }
});

test("D1 adapter supports SQLite functions used by migrations and application queries", () => {
  const db = openSqliteD1Database();
  try {
    const row = db.prepare("SELECT unixepoch() AS now, changes() AS changed").first();
    assert.equal(Number.isInteger(row.now), true);
    assert.equal(row.changed, 0);
  } finally {
    db.close();
  }
});

test("D1 adapter applies the complete repository migration chain", async () => {
  const db = openSqliteD1Database();
  try {
    const directory = resolve(process.cwd(), "migrations");
    const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
    assert.ok(files.length > 0);
    for (const file of files) db.exec(await readFile(resolve(directory, file), "utf8"));
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().results.map((row) => row.name));
    for (const name of ["companies", "users", "orders", "order_payments", "subscription_plans", "company_subscriptions", "subscription_events"]) {
      assert.equal(tables.has(name), true, `missing migrated table: ${name}`);
    }
    const columns = db.prepare("PRAGMA table_info(company_subscriptions)").all().results.map((row) => row.name);
    assert.ok(columns.includes("provider_event_at"));
    assert.ok(columns.includes("last_provider_event_id"));
  } finally {
    db.close();
  }
});


test("D1 batch preserves write metadata for INSERT RETURNING", () => {
  const db = openSqliteD1Database();
  try {
    db.exec("CREATE TABLE returning_rows (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
    const results = db.batch([
      db.prepare("INSERT INTO returning_rows (label) VALUES (?) RETURNING id, label").bind("created"),
    ]);
    assert.deepEqual(results[0].results, [{ id: 1, label: "created" }]);
    assert.equal(results[0].meta.changes, 1);
    assert.equal(results[0].meta.last_row_id, 1);
    assert.equal(results[0].meta.rows_written, 1);
  } finally {
    db.close();
  }
});

test("D1 batch reports zero write metadata for ordinary SELECT after a write", () => {
  const db = openSqliteD1Database();
  try {
    db.exec("CREATE TABLE read_rows (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
    const results = db.batch([
      db.prepare("INSERT INTO read_rows (label) VALUES (?)").bind("created"),
      db.prepare("SELECT id, label FROM read_rows"),
    ]);
    assert.equal(results[0].meta.changes, 1);
    assert.equal(results[1].meta.changes, 0);
    assert.equal(results[1].meta.rows_read, 1);
  } finally {
    db.close();
  }
});
