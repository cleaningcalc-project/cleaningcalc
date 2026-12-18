import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = resolve(import.meta.dirname, "..");
const MIGRATOR = join(ROOT, "scripts", "migrate-sqlite.mjs");

test("migration runner refuses an existing application schema without a migration ledger", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cleaningcalc-migrate-"));
  const databasePath = join(directory, "existing.sqlite");
  try {
    const db = new DatabaseSync(databasePath);
    db.exec("CREATE TABLE companies (id TEXT PRIMARY KEY)");
    db.close();

    const result = spawnSync(process.execPath, [MIGRATOR], {
      cwd: ROOT,
      env: { ...process.env, SQLITE_PATH: databasePath },
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Refusing to apply the full migration chain/);

    const verify = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const tables = verify.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
      ).all().map(row => row.name);
      assert.deepEqual(tables, ["companies"]);
    } finally {
      verify.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
