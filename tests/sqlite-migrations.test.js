import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

function runMigration(env) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, ["scripts/migrate-sqlite.mjs"], {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", code => resolveResult({ code, stdout, stderr }));
  });
}

test("simultaneous SQLite startup migrations apply each migration exactly once", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "cleaningcalc-migration-race-"));
  const databasePath = resolve(directory, "shared.sqlite");
  const env = { ...process.env, SQLITE_PATH: databasePath };

  try {
    const [first, second] = await Promise.all([
      runMigration(env),
      runMigration(env),
    ]);
    assert.equal(first.code, 0, first.stderr || first.stdout);
    assert.equal(second.code, 0, second.stderr || second.stdout);

    const migrationFiles = (await readdir(resolve(process.cwd(), "migrations")))
      .filter(name => /^\d+_.*\.sql$/.test(name))
      .sort();
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const rows = db.prepare(
        "SELECT filename FROM _schema_migrations ORDER BY filename"
      ).all().map(row => row.filename);
      assert.deepEqual(rows, migrationFiles);
      assert.equal(new Set(rows).size, migrationFiles.length);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
