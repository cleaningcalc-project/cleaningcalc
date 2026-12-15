import { readdir, stat, statfs } from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";

const backupDirectory = resolve(process.env.SQLITE_BACKUP_DIR || "./backups");
const maxAgeHours = Number(process.env.SQLITE_BACKUP_MAX_AGE_HOURS || 26);
const minFreeGb = Number(process.env.SQLITE_MIN_FREE_GB || 1);
if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) throw new Error("SQLITE_BACKUP_MAX_AGE_HOURS must be positive");
if (!Number.isFinite(minFreeGb) || minFreeGb < 0) throw new Error("SQLITE_MIN_FREE_GB must be zero or greater");

const namePattern = /^cleaningcalc-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}\.sqlite$/;
const entries = await readdir(backupDirectory, { withFileTypes: true });
const backups = [];
for (const entry of entries) {
  if (!entry.isFile() || !namePattern.test(entry.name)) continue;
  const path = join(backupDirectory, entry.name);
  const info = await stat(path);
  if (info.size > 0) backups.push({ path, name: entry.name, info });
}
backups.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || b.name.localeCompare(a.name));
if (!backups.length) throw new Error(`No valid managed SQLite backups found in ${backupDirectory}`);

const latest = backups[0];
const ageHours = (Date.now() - latest.info.mtimeMs) / 3_600_000;
if (ageHours < -0.083) throw new Error("Latest backup timestamp is unexpectedly in the future");
if (ageHours > maxAgeHours) {
  throw new Error(`Latest backup is stale: ${ageHours.toFixed(2)} hours (limit ${maxAgeHours})`);
}
const permissions = latest.info.mode & 0o777;
if (permissions !== 0o600) {
  throw new Error(`Latest backup permissions must be 0600; found ${permissions.toString(8)}`);
}

const verification = spawnSync(process.execPath, [
  "scripts/verify-sqlite-backup.mjs", latest.path,
], { cwd: process.cwd(), encoding: "utf8" });
if (verification.status !== 0) {
  throw new Error(`Latest backup verification failed: ${verification.stderr || verification.stdout}`);
}

const filesystem = await statfs(backupDirectory);
const freeBytes = Number(filesystem.bavail) * Number(filesystem.bsize);
const minFreeBytes = minFreeGb * 1024 ** 3;
if (freeBytes < minFreeBytes) {
  throw new Error(`Low disk space: ${(freeBytes / 1024 ** 3).toFixed(2)} GiB available; minimum ${minFreeGb} GiB`);
}

console.log(JSON.stringify({
  status: "healthy",
  latestBackup: latest.name,
  backupAgeHours: Number(ageHours.toFixed(2)),
  backupBytes: latest.info.size,
  permissions: "0600",
  integrity: "ok",
  foreignKeyViolations: 0,
  freeDiskGiB: Number((freeBytes / 1024 ** 3).toFixed(2)),
  thresholds: { maxBackupAgeHours: maxAgeHours, minFreeGiB: minFreeGb },
}, null, 2));
