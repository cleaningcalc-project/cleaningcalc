import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const MIGRATOR = join(ROOT, "scripts", "migrate-sqlite.mjs");
const BACKUP = join(ROOT, "scripts", "backup-sqlite.mjs");
const RESTORE = join(ROOT, "scripts", "restore-sqlite.mjs");

function run(script, args, env) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `${script} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

test("fresh SQLite database survives backup and restore with tenant data and schema intact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cleaningcalc-backup-"));
  const database = join(directory, "source.sqlite");
  const backup = join(directory, "backup.sqlite");
  const restored = join(directory, "restored.sqlite");
  const env = {
    ...process.env,
    SQLITE_PATH: database,
    SQLITE_BACKUP_DIR: directory,
  };

  try {
    run(MIGRATOR, [], env);

    const db = new DatabaseSync(database);
    try {
      db.prepare("INSERT INTO companies (id, name, city) VALUES (?, ?, ?)").run("tenant-a", "Synthetic Company", "Test City");
      db.prepare("INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)").run("user-a", "owner@example.test", "synthetic-hash");
      db.prepare("INSERT INTO company_memberships (company_id, user_id, role) VALUES (?, ?, ?)").run("tenant-a", "user-a", "owner");
      db.prepare("INSERT INTO company_settings (company_id) VALUES (?)").run("tenant-a");
    } finally {
      db.close();
    }

    run(BACKUP, [backup], env);
    run(RESTORE, [backup, restored], env);

    const copy = new DatabaseSync(restored, { readOnly: true });
    try {
      assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(copy.prepare("PRAGMA foreign_key_check").all(), []);
      const tenant = copy.prepare("SELECT c.id, c.name, u.email, m.role FROM companies c JOIN company_memberships m ON m.company_id = c.id JOIN users u ON u.id = m.user_id").get();
      assert.deepEqual({ ...tenant }, { id: "tenant-a", name: "Synthetic Company", email: "owner@example.test", role: "owner" });
      assert.ok(copy.prepare("SELECT 1 FROM company_settings WHERE company_id = ?").get("tenant-a"));
      assert.ok(copy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'prevent_order_payment_update'").get());
    } finally {
      copy.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
