import { readdir, stat, unlink } from "node:fs/promises";
import { resolve, join, basename } from "node:path";

const args = process.argv.slice(2);
let directory = process.env.SQLITE_BACKUP_DIR || "./backups";
let keep = 14;
let apply = false;

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--apply") {
    apply = true;
  } else if (arg === "--keep") {
    const value = Number(args[++index]);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error("--keep must be a positive integer");
    }
    keep = value;
  } else if (arg.startsWith("--")) {
    throw new Error(`Unknown option: ${arg}`);
  } else if (directory === "./backups") {
    directory = arg;
  } else {
    throw new Error("Only one backup directory may be specified");
  }
}

const backupDirectory = resolve(directory);
const managedBackupName = /^cleaningcalc-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}\.sqlite$/;
const entries = await readdir(backupDirectory, { withFileTypes: true });
const backups = [];

for (const entry of entries) {
  if (!entry.isFile() || !managedBackupName.test(entry.name)) continue;
  const path = join(backupDirectory, entry.name);
  const info = await stat(path);
  if (!info.isFile()) continue;
  backups.push({ path, name: entry.name, modifiedAt: info.mtimeMs, bytes: info.size });
}

backups.sort((left, right) =>
  right.modifiedAt - left.modifiedAt || right.name.localeCompare(left.name)
);
const retained = backups.slice(0, keep);
const candidates = backups.slice(keep);
const deleted = [];

for (const backup of candidates) {
  if (apply) {
    await unlink(backup.path);
    deleted.push(backup.name);
  }
}

console.log(JSON.stringify({
  directory: backupDirectory,
  mode: apply ? "apply" : "dry-run",
  policy: `retain newest ${keep} managed backup files`,
  discovered: backups.length,
  retained: retained.map(item => item.name),
  wouldDelete: candidates.map(item => item.name),
  deleted,
  ignored: "non-matching files, directories and symbolic links are never removed",
}, null, 2));
