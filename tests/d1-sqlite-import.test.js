import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM _schema_migrations").get().count), 17);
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
