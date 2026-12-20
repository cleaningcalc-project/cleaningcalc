import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { linkSync, lstatSync, mkdtempSync, rmSync, chmodSync } from "node:fs";
import { resolve, dirname, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { pilotPath, requireExisting, checkRelease, releaseMigrations } from "../server/pilot-db.js";

const root=fileURLToPath(new URL("../",import.meta.url));
process.umask(0o077);
const mode=process.argv[2];
if (!["init","upgrade","check"].includes(mode)) throw Error("Specify init, upgrade or check");
const path=pilotPath(process.env);
const files=releaseMigrations();

function run(script,source,...args) {
  const env={SQLITE_PATH:source,SQLITE_BACKUP_DIR:process.env.SQLITE_BACKUP_DIR};
  const result=spawnSync(process.execPath,[join(root,"scripts",script+".mjs"),...args],
    {cwd:root,env,encoding:"utf8"});
  if (result.status!==0) throw Error(script+" failed: "+(result.stderr || result.error?.message));
  return result.stdout;
}

function apply(db,pending) {
  const record=db.prepare("INSERT INTO _schema_migrations(filename) VALUES(?)");
  for (const file of pending) {
    db.exec(file.sql);
    record.run(file.name);
  }
  checkRelease(db,files);
}

function checkFile(file) {
  requireExisting(file);
  const db=new DatabaseSync(file,{readOnly:true});
  try { checkRelease(db,files); } finally { db.close(); }
}

function snapshot(source,stage) {
  const report=JSON.parse(run("backup-sqlite",source));
  console.log("Verified backup:",report.backup);
  const restored=join(stage,"restored.sqlite");
  run("restore-sqlite",source,report.path,restored);
  return restored;
}

function prepare(stage) {
  const backups=process.env.SQLITE_BACKUP_DIR;
  if (!isAbsolute(backups||"") || resolve(backups)===dirname(path)) throw Error("Set a separate absolute SQLITE_BACKUP_DIR");
  const dir=lstatSync(backups);
  if (!dir.isDirectory() || (dir.mode&0o077)) throw Error("Use a private backup directory (0700)");
  if (mode==="init") {
    for (const suffix of ["","-wal","-shm","-journal"]) {
      if (lstatSync(path+suffix,{throwIfNoEntry:false})) throw Error("Refusing to overwrite an existing database or sidecar");
    }
    const fresh=join(stage,"fresh.sqlite");
    run("migrate-sqlite",fresh);
    chmodSync(fresh,0o600);
    checkFile(fresh);
    checkFile(snapshot(fresh,stage));
    linkSync(fresh,path);
    return;
  }
  requireExisting(path);
  const source=new DatabaseSync(path);
  try {
    // Hold the writer reservation across the snapshot and rehearsal.
    source.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    const pending=checkRelease(source,files,true);
    if (pending.length) {
      const restored=snapshot(path,stage);
      const rehearsal=new DatabaseSync(restored);
      try {
        rehearsal.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
        apply(rehearsal,checkRelease(rehearsal,files,true));
        rehearsal.exec("COMMIT");
      } finally { rehearsal.close(); }
      checkFile(restored);
      apply(source,pending);
    }
    source.exec("COMMIT");
    console.log("Migrations applied:",pending.length);
  } finally { source.close(); }
}

if (mode==="check") checkFile(path);
else {
  const stage=mkdtempSync(join(dirname(path),".pilot-"));
  try { prepare(stage); } finally { rmSync(stage,{recursive:true,force:true}); }
}
console.log("Pilot database verified, migrations:",files.length);
