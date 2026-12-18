import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const MIGRATOR = join(ROOT, "scripts", "migrate-sqlite.mjs");
const IMPORTER = join(ROOT, "scripts", "import-d1-sqlite.mjs");

function run(script, args, env) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });
}

test("D1 data export imports into a fresh migrated SQLite database and preserves tenant isolation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cleaningcalc-d1-import-"));
  const database = join(directory, "target.sqlite");
  const dump = join(directory, "d1-data.sql");
  const env = { ...process.env, SQLITE_PATH: database };

  try {
    const migrated = run(MIGRATOR, [], env);
    assert.equal(migrated.status, 0, migrated.stderr);

    await writeFile(dump, `-- Wrangler D1 data export
PRAGMA foreign_keys=OFF;
PRAGMA defer_foreign_keys=TRUE;
BEGIN TRANSACTION;
INSERT INTO "companies" ("id", "name", "city") VALUES ('tenant-a', 'Company; A', 'City A');
INSERT INTO "companies" ("id", "name", "city") VALUES ('tenant-b', 'Company B', 'City B');
INSERT INTO "users" ("id", "email", "password_hash") VALUES ('owner-a', 'a@example.test', 'synthetic-hash-a');
INSERT INTO "users" ("id", "email", "password_hash") VALUES ('owner-b', 'b@example.test', 'synthetic-hash-b');
INSERT INTO "company_memberships" ("company_id", "user_id", "role") VALUES ('tenant-a', 'owner-a', 'owner');
INSERT INTO "company_memberships" ("company_id", "user_id", "role") VALUES ('tenant-b', 'owner-b', 'owner');
INSERT INTO "d1_migrations" ("id", "name", "applied_at") VALUES (1, '0001_init.sql', 1);
COMMIT;
`);

    const imported = run(IMPORTER, [dump], env);
    assert.equal(imported.status, 0, `${imported.stdout}\n${imported.stderr}`);

    const db = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM companies").get().count), 2);
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM company_memberships").get().count), 2);
      assert.equal(db.prepare("SELECT name FROM companies WHERE id = 'tenant-a'").get().name, "Company; A");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      const expected = (await readdir(new URL("../migrations/", import.meta.url))).filter(name => name.endsWith(".sql")).sort();
      assert.deepEqual(db.prepare("SELECT filename FROM _schema_migrations ORDER BY filename").all().map(row => row.filename), expected);
      assert.ok(db.prepare("PRAGMA table_info(orders)").all().some(column => column.name === "duration_minutes" && !column.notnull));
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("D1 importer rejects non-data SQL without changing the target database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cleaningcalc-d1-import-reject-"));
  const database = join(directory, "target.sqlite");
  const dump = join(directory, "unsafe.sql");
  const env = { ...process.env, SQLITE_PATH: database };

  try {
    const migrated = run(MIGRATOR, [], env);
    assert.equal(migrated.status, 0, migrated.stderr);
    await writeFile(dump, "DROP TABLE companies;");
    const imported = run(IMPORTER, [dump], env);
    assert.notEqual(imported.status, 0);
    assert.match(imported.stderr, /non-INSERT statement/);

    const db = new DatabaseSync(database, { readOnly: true });
    try {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'companies'").get());
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM companies").get().count), 0);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function withTarget(t, callback) {
  const directory = await mkdtemp(join(tmpdir(), "cleaningcalc-import-check-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "target.sqlite");
  const dump = join(directory, "fixture.sql");
  const env = { ...process.env, SQLITE_PATH: database };
  const migrated = run(MIGRATOR, [], env);
  assert.equal(migrated.status, 0, migrated.stderr);
  await writeFile(dump, "INSERT INTO companies(id,name) VALUES ('a','Demo; A'),('b','Demo B');");
  const db = new DatabaseSync(database);
  try {
    await callback(db, (...args) => run(IMPORTER, [...args, dump], env), dump);
  } finally {
    db.close();
  }
}

test("dry run counts imported rows then rolls back before a real import", t =>
  withTarget(t, (db, invoke) => {
    const trial = invoke("--dry-run");
    assert.equal(trial.status, 0, trial.stderr);
    const report = JSON.parse(trial.stdout);
    assert.equal(report.committed, false);
    assert.deepEqual(report.importedTables, [{ table: "companies", rows: 2 }]);
    assert.equal(db.prepare("SELECT count(*) n FROM companies").get().n, 0);
    const imported = invoke();
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(JSON.parse(imported.stdout).committed, true);
    assert.equal(db.prepare("SELECT count(*) n FROM companies").get().n, 2);
    assert.match(invoke().stderr, /non-empty table/);
    assert.equal(db.prepare("SELECT count(*) n FROM companies").get().n, 2);
  }));

test("legacy structure is rejected even with a complete migration ledger", t =>
  withTarget(t, (db, invoke) => {
    db.exec("ALTER TABLE users ADD COLUMN legacy_flag TEXT");
    assert.match(invoke().stderr, /Target schema differs/);
    assert.equal(db.prepare("SELECT count(*) n FROM companies").get().n, 0);
  }));

test("missing ledger entry stops import before writing", t =>
  withTarget(t, (db, invoke) => {
    db.exec("DELETE FROM _schema_migrations WHERE filename LIKE '0017_%'");
    assert.match(invoke().stderr, /migration ledger does not match/);
    assert.equal(db.prepare("SELECT count(*) n FROM companies").get().n, 0);
  }));

test("a broken membership rolls back all previously imported company rows", t =>
  withTarget(t, async (db, invoke, dump) => {
    await writeFile(dump, `INSERT INTO companies(id,name) VALUES ('a','Demo');
      INSERT INTO company_memberships(company_id,user_id,role) VALUES ('a','missing','owner');`);
    for (const flags of [["--dry-run"], []]) {
      const result = invoke(...flags);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /foreign-key violations/);
      assert.equal(db.prepare("SELECT count(*) n FROM companies").get().n, 0);
    }
  }));
