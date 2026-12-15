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


test("SQLite backup retention is dry-run by default and only deletes managed old backups", async () => {
  const { mkdir, writeFile, utimes } = await import("node:fs/promises");
  const directory = await mkdtemp(resolve(tmpdir(), "cleaningcalc-retention-test-"));
  const backupDirectory = resolve(directory, "backups");
  await mkdir(backupDirectory);
  const names = [
    "cleaningcalc-2026-12-10T00-00-00-000Z-00000001.sqlite",
    "cleaningcalc-2026-12-11T00-00-00-000Z-00000002.sqlite",
    "cleaningcalc-2026-12-12T00-00-00-000Z-00000003.sqlite",
  ];
  const run = (args = []) => spawnSync(NODE, ["scripts/prune-sqlite-backups.mjs", backupDirectory, ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });

  try {
    for (let index = 0; index < names.length; index += 1) {
      const path = resolve(backupDirectory, names[index]);
      await writeFile(path, "synthetic-backup");
      const time = new Date(Date.UTC(2026, 11, 10 + index));
      await utimes(path, time, time);
    }
    await writeFile(resolve(backupDirectory, "keep-this.txt"), "not a managed backup");
    await mkdir(resolve(backupDirectory, "cleaningcalc-2026-12-09T00-00-00-000Z-00000000.sqlite"));

    const dryRun = run(["--keep", "1"]);
    assert.equal(dryRun.status, 0, dryRun.stderr || dryRun.stdout);
    assert.match(dryRun.stdout, /"mode": "dry-run"/);
    assert.match(dryRun.stdout, /"wouldDelete": \[/);
    for (const name of names) {
      await stat(resolve(backupDirectory, name));
    }

    const apply = run(["--keep", "1", "--apply"]);
    assert.equal(apply.status, 0, apply.stderr || apply.stdout);
    assert.match(apply.stdout, /"mode": "apply"/);
    assert.equal((await stat(resolve(backupDirectory, names[2]))).isFile(), true);
    await assert.rejects(stat(resolve(backupDirectory, names[0])));
    await assert.rejects(stat(resolve(backupDirectory, names[1])));
    assert.equal((await stat(resolve(backupDirectory, "keep-this.txt"))).isFile(), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("SQLite backup health check verifies freshness, integrity, permissions and disk headroom", async () => {
  const { mkdir, utimes } = await import("node:fs/promises");
  const directory = await mkdtemp(resolve(tmpdir(), "cleaningcalc-health-test-"));
  const database = resolve(directory, "source.sqlite");
  const backupDirectory = resolve(directory, "backups");
  await mkdir(backupDirectory);
  const env = {
    ...process.env,
    SQLITE_PATH: database,
    SQLITE_BACKUP_DIR: backupDirectory,
    SQLITE_BACKUP_MAX_AGE_HOURS: "26",
    SQLITE_MIN_FREE_GB: "0",
  };
  const run = (script, args = []) => spawnSync(NODE, [script, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });

  try {
    const migrate = run("scripts/migrate-sqlite.mjs");
    assert.equal(migrate.status, 0, migrate.stderr || migrate.stdout);

    const create = run("scripts/backup-sqlite.mjs");
    assert.equal(create.status, 0, create.stderr || create.stdout);

    const healthy = run("scripts/check-sqlite-backup-health.mjs");
    assert.equal(healthy.status, 0, healthy.stderr || healthy.stdout);
    assert.match(healthy.stdout, /"status": "healthy"/);
    assert.match(healthy.stdout, /"integrity": "ok"/);

    const backupName = JSON.parse(create.stdout).backup;
    const backupPath = resolve(backupDirectory, backupName);
    const stale = new Date(Date.now() - 27 * 60 * 60 * 1000);
    await utimes(backupPath, stale, stale);

    const unhealthy = run("scripts/check-sqlite-backup-health.mjs");
    assert.notEqual(unhealthy.status, 0);
    assert.match(unhealthy.stderr, /Latest backup is stale/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("SQLite backup refuses a dangling symlink destination without writing through it", async () => {
  const { writeFile, readFile, symlink } = await import("node:fs/promises");
  const directory = await mkdtemp(resolve(tmpdir(), "cleaningcalc-backup-symlink-test-"));
  const database = resolve(directory, "source.sqlite");
  const outsideTarget = resolve(directory, "outside-target.sqlite");
  const destination = resolve(directory, "backup.sqlite");
  const env = { ...process.env, SQLITE_PATH: database };
  const run = (script, args = []) => spawnSync(NODE, [script, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });

  try {
    const migrate = run("scripts/migrate-sqlite.mjs");
    assert.equal(migrate.status, 0, migrate.stderr || migrate.stdout);
    await writeFile(destination, ""); // replaced below with a dangling symlink
    await (await import("node:fs/promises")).unlink(destination);
    await symlink(outsideTarget, destination);

    const backup = run("scripts/backup-sqlite.mjs", [destination]);
    assert.notEqual(backup.status, 0);
    assert.match(backup.stderr, /Refusing to overwrite existing backup|EEXIST/);
    await assert.rejects(readFile(outsideTarget));
    const linkInfo = await (await import("node:fs/promises")).lstat(destination);
    assert.equal(linkInfo.isSymbolicLink(), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
