import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.cwd();
const NODE = process.execPath;

test("SQLite backup is consistent, private, verifiable and never overwritten", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "cleaningcalc-backup-test-"));
  const database = resolve(directory, "source.sqlite");
  const backup = resolve(directory, "backup.sqlite");
  const env = { ...process.env, SQLITE_PATH: database };
  const run = (script, args = []) => spawnSync(NODE, [script, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });

  try {
    const migrate = run("scripts/migrate-sqlite.mjs");
    assert.equal(migrate.status, 0, migrate.stderr || migrate.stdout);

    const create = run("scripts/backup-sqlite.mjs", [backup]);
    assert.equal(create.status, 0, create.stderr || create.stdout);
    assert.match(create.stdout, /"integrity": "ok"/);

    const details = await stat(backup);
    assert.equal(details.isFile(), true);
    assert.equal(details.mode & 0o777, 0o600);

    const verify = run("scripts/verify-sqlite-backup.mjs", [backup]);
    assert.equal(verify.status, 0, verify.stderr || verify.stdout);
    assert.match(verify.stdout, /"foreignKeyViolations": 0/);

    const overwrite = run("scripts/backup-sqlite.mjs", [backup]);
    assert.notEqual(overwrite.status, 0);
    assert.match(overwrite.stderr, /Refusing to overwrite existing backup/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("SQLite restore publishes a verified new database and never overwrites a destination", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "cleaningcalc-restore-test-"));
  const database = resolve(directory, "source.sqlite");
  const backup = resolve(directory, "backup.sqlite");
  const restored = resolve(directory, "restored.sqlite");
  const env = { ...process.env, SQLITE_PATH: database };
  const run = (script, args = []) => spawnSync(NODE, [script, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });

  try {
    const migrate = run("scripts/migrate-sqlite.mjs");
    assert.equal(migrate.status, 0, migrate.stderr || migrate.stdout);

    const create = run("scripts/backup-sqlite.mjs", [backup]);
    assert.equal(create.status, 0, create.stderr || create.stdout);

    const restore = run("scripts/restore-sqlite.mjs", [backup, restored]);
    assert.equal(restore.status, 0, restore.stderr || restore.stdout);
    assert.match(restore.stdout, /"foreignKeyViolations": 0/);

    const details = await stat(restored);
    assert.equal(details.isFile(), true);
    assert.equal(details.size, (await stat(backup)).size);
    assert.equal(details.mode & 0o777, 0o600);

    const verify = run("scripts/verify-sqlite-backup.mjs", [restored]);
    assert.equal(verify.status, 0, verify.stderr || verify.stdout);

    const overwrite = run("scripts/restore-sqlite.mjs", [backup, restored]);
    assert.notEqual(overwrite.status, 0);
    assert.match(overwrite.stderr, /EEXIST|file already exists/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
