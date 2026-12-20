import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,readFileSync,writeFileSync,mkdirSync,existsSync,statSync,readdirSync,symlinkSync} from "node:fs";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {parseEnv} from "node:util";

const script=resolve("scripts/pilot-install.mjs");
const origin="https://pilot.example.test";
const skip=process.platform!=="linux" || process.getuid()===0;
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),"cc-installer-"));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const target=join(home,"pilot");
  const bin=join(home,"bin");
  mkdirSync(bin);
  const env={HOME:home,PATH:bin+":"+process.env.PATH,XDG_CONFIG_HOME:join(home,"config")};
  const run=(...args)=>spawnSync(process.execPath,[script,...args],{env,encoding:"utf8",timeout:120000});
  return {home,target,bin,run};
}

test("unprivileged pilot installs a private verified release without starting services",{skip},t=>{
  const {home,target,run}=fixture(t);
  const result=run(origin,target);
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.services,"prepared");
  assert.equal(report.health,"connected");
  assert.equal(report.backup,"verified");
  assert.equal(existsSync(join(home,"config")),false);
  assert.equal(statSync(target).mode&0o777,0o700);
  assert.equal(statSync(join(target,"pilot.env")).mode&0o777,0o600);
  const cfg=parseEnv(readFileSync(join(target,"pilot.env"),"utf8"));
  assert.equal(cfg.APP_ORIGIN,origin);
  assert.equal(cfg.HOST,"127.0.0.1");
  assert.equal(cfg.MAIL_PROVIDER,"off");
  assert.equal(cfg.OWNER_SIGNUP,"invite");
  assert.equal(statSync(cfg.SQLITE_PATH).mode&0o777,0o600);
  assert.equal(readdirSync(cfg.SQLITE_BACKUP_DIR).length,1);
  const backup=readFileSync(join(target,"units/cleaningcalc-pilot-backup.service"),"utf8");
  assert.ok(backup.includes(cfg.SQLITE_PATH));
  assert.doesNotMatch(backup,/EnvironmentFile|--apply/);
  const prior=readFileSync(cfg.SQLITE_PATH);
  assert.match(run(origin,target).stderr,/Refusing to overwrite/);
  assert.deepEqual(readFileSync(cfg.SQLITE_PATH),prior);
});

test("unsafe paths, duplicate service units and bad origins fail before setup",{skip},t=>{
  const {home,bin,run,target}=fixture(t);
  symlinkSync(join(home,"missing"),target);
  assert.match(run(origin,target).stderr,/Refusing to overwrite/);
  const fresh=join(home,"unused");
  for(const url of ["http://pilot.example.test","https://example.test/a","https://example.test:3443"]){
    assert.notEqual(run(url,fresh).status,0);
  }
  assert.notEqual(run(origin,fresh+"%h").status,0);
  writeFileSync(join(bin,"systemctl"),"#!/bin/sh\necho loaded\n",{mode:0o700});
  assert.match(run(origin,fresh,"--enable").stderr,/Existing systemd unit/);
  assert.equal(existsSync(fresh),false);
});

test("failed service activation rolls back only new units and preserves the verified database",{skip},t=>{
  const {home,target,bin,run}=fixture(t);
  writeFileSync(join(bin,"systemctl"),`#!/bin/sh
echo "$2" >> "$HOME/commands"
case "$2" in
  show) echo not-found ;;
  enable) echo 'activation refused' >&2; exit 1 ;;
esac
`,{mode:0o700});
  const result=run(origin,target,"--enable");
  assert.match(result.stderr,/activation refused/);
  assert.ok(existsSync(join(target,"state/cleaningcalc.sqlite")));
  assert.deepEqual(readdirSync(join(home,"config/systemd/user")),[]);
  assert.match(readFileSync(join(home,"commands"),"utf8"),/enable\ndisable\ndaemon-reload/);
});

test("pilot update rehearses, preserves the database and settings, then rolls back code only",{skip,timeout:120000},async t=>{
  const {target,run}=fixture(t);
  const installed=run(origin,target);
  assert.equal(installed.status,0,installed.stderr);
  const app=join(target,"app"),config=join(target,"pilot.env");
  const marker=join(app,"index.html");
  const original=readFileSync(marker,"utf8");
  writeFileSync(marker,original+"<!-- prior release -->");
  const settings=readFileSync(config,"utf8");
  const {SQLITE_PATH}=parseEnv(settings);
  const {DatabaseSync}=await import("node:sqlite");
  function record(name){
    const db=new DatabaseSync(SQLITE_PATH);
    try {db.prepare("INSERT INTO companies(id,name) VALUES(?,?)").run(name,name);}
    finally{db.close();}
  }
  record("before");
  const update=(...args)=>spawnSync(process.execPath,["scripts/pilot-update.mjs",target,...args],
    {encoding:"utf8",timeout:60000});
  const check=update();
  assert.equal(check.status,0,check.stderr);
  assert.equal(JSON.parse(check.stdout).rehearsal,"passed");
  assert.match(readFileSync(marker,"utf8"),/prior release/);
  assert.notEqual(update("--rollback-stopped","../app").status,0);
  const {createServer}=await import("node:net");
  const busy=createServer();
  await new Promise((ok,fail)=>busy.once("error",fail).listen(3000,"127.0.0.1",ok));
  try{
    assert.notEqual(update("--apply-stopped").status,0);
    assert.match(readFileSync(marker,"utf8"),/prior release/);
  }finally{await new Promise(done=>busy.close(done));}
  const applied=update("--apply-stopped");
  assert.equal(applied.status,0,applied.stderr);
  assert.equal(readFileSync(marker,"utf8"),original);
  const {previous,backup}=JSON.parse(applied.stdout);
  assert.ok(existsSync(join(target,"backups",backup)));
  record("after");
  const restored=update("--rollback-stopped",previous);
  assert.equal(restored.status,0,restored.stderr);
  assert.match(readFileSync(marker,"utf8"),/prior release/);
  assert.equal(readFileSync(config,"utf8"),settings);
  const db=new DatabaseSync(SQLITE_PATH,{readOnly:true});
  try {assert.equal(db.prepare("SELECT count(*) n FROM companies").get().n,2);}
  finally{db.close();}
  assert.ok(!existsSync(join(target,".update-lock")));
});
