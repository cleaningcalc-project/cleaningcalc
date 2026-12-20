import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root=fileURLToPath(new URL("../",import.meta.url));
const output=resolve(process.argv[2]||"cleaningcalc-pilot.tar.gz");
process.umask(0o077);
const staging=mkdtempSync(join(dirname(output),".bundle-"));
const files=[
  "package.json","index.html","auth.html","quote.html","landing.html","estimate.html",
  "docs/RUSSIAN_HOSTING_MIGRATION_PLAN.md","deploy/PILOT.md",
  "deploy/nginx/cleaningcalc.conf.example","deploy/systemd/cleaningcalc.service.example",
  "deploy/systemd/cleaningcalc-backup.service.example","deploy/systemd/cleaningcalc-backup.timer.example",
  "server/http-server.js","server/d1-adapter.js","server/pilot-db.js",
  "tests/pilot-release.test.js","tests/http-server.test.js","tests/postbox.test.js","tests/owner-invites.test.js",
  ...["start","pilot-install","pilot-ready","pilot-update","pilot-invite","mail-check","pilot-db","migrate-sqlite","backup-sqlite","restore-sqlite","verify-sqlite-backup",
      "check-sqlite-backup-health","prune-sqlite-backups","import-d1-sqlite","pilot-bundle"].map(name=>"scripts/"+name+".mjs")
];

function run(cmd,args,cwd){
  const result=spawnSync(cmd,args,{cwd,env:{PATH:process.env.PATH},encoding:"utf8",timeout:120000});
  if(result.status!==0)throw Error(result.error?.message||result.stderr+result.stdout);
}
try {
  const handlers=readdirSync(join(root,"functions/api"),{recursive:true});
  files.push(...handlers.filter(name=>/^(?:[\w-]+\/)*[\w-]+\.js$/.test(name)).map(name=>"functions/api/"+name));
  files.push(...readdirSync(join(root,"migrations")).filter(name=>/^\d+_[\w-]+\.sql$/.test(name)).map(name=>"migrations/"+name));
  for (const file of files) {
    let path=root;
    for(const segment of file.split("/")){
      path=join(path,segment);
      if(lstatSync(path).isSymbolicLink())throw Error("Symbolic link in release input: "+file);
    }
    if(!lstatSync(path).isFile())throw Error("Missing file: "+file);
  }
  const archive=join(staging,"pilot.tar.gz"),unpacked=join(staging,"check");
  mkdirSync(unpacked);
  run("tar",["--owner=0","--group=0","--mtime=@0","--mode=u=rw,go=r","-czf",archive,"--",...files.sort()],root);
  chmodSync(archive,0o600);
  run("tar",["-xzf",archive,"--no-same-owner"],unpacked);
  run(process.execPath,["--test","tests/pilot-release.test.js","tests/http-server.test.js","tests/postbox.test.js","tests/owner-invites.test.js"],unpacked);
  const sha256=createHash("sha256").update(readFileSync(archive)).digest("hex");
  linkSync(archive,output);
  console.log(JSON.stringify({output,sha256,files:files.length,rehearsal:"passed"}));
} finally { rmSync(staging,{recursive:true,force:true}); }
