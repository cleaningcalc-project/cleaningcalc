import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAppServer, startServer } from "../server/http-server.js";
import { releaseMigrations, verifyPilot } from "../server/pilot-db.js";

const origin="https://pilot.example.test";
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),"cleaningcalc-release-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const state=join(root,"state"),backups=join(root,"backups");
  for (const dir of [state,backups]) mkdirSync(dir,{mode:0o700});
  const env={NODE_ENV:"production",PUBLIC_ORIGIN:origin,APP_ORIGIN:origin,
    SQLITE_PATH:join(state,"app.sqlite"),SQLITE_BACKUP_DIR:backups};
  function run(script,...args) {
    return spawnSync(process.execPath,[resolve("scripts",script+".mjs"),...args],{env,encoding:"utf8",timeout:30000});
  }
  function ok(script,...args) {
    const result=run(script,...args);
    assert.equal(result.status,0,result.stderr);
    return result.stdout;
  }
  return {env,state,backups,run,ok};
}

test("production refuses a missing or inconsistent database, unsafe bind, invalid trial or accidental reinitialization",t=>{
  const {env,ok,run}=fixture(t);
  assert.throws(()=>startServer({env}),/ENOENT/);
  assert.equal(existsSync(env.SQLITE_PATH),false);
  ok("pilot-db","init");
  assert.throws(()=>startServer({env,host:"0.0.0.0"}),/loopback/);
  assert.throws(()=>verifyPilot({...env,SIGNUP_TRIAL_DAYS:"7"}),/trial/);
  assert.match(run("pilot-db","init").stderr,/overwrite/);
  const db=new DatabaseSync(env.SQLITE_PATH);
  db.exec("DROP TRIGGER activate_verified_signup_trial");
  db.close();
  assert.throws(()=>verifyPilot(env),/schema differs/);
  assert.match(run("pilot-db","upgrade").stderr,/schema differs/);
});

test("upgrade rehearses on a restored snapshot and keeps the original schema in its backup",t=>{
  const {env,backups,ok,run}=fixture(t);
  const db=new DatabaseSync(env.SQLITE_PATH);
  const files=releaseMigrations();
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE _schema_migrations(filename TEXT PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)");
  for (const file of files.slice(0,-1)){
    db.exec(file.sql);
    db.prepare("INSERT INTO _schema_migrations(filename) VALUES(?)").run(file.name);
  }
  db.exec("INSERT INTO companies(id,name) VALUES('example','Fixture')");
  db.close();
  chmodSync(env.SQLITE_PATH,0o600);
  assert.throws(()=>verifyPilot(env),/pilot:upgrade/);
  const directory=env.SQLITE_BACKUP_DIR;
  env.SQLITE_BACKUP_DIR=env.SQLITE_PATH;
  assert.notEqual(run("pilot-db","upgrade").status,0);
  assert.throws(()=>verifyPilot(env),/pilot:upgrade/);
  env.SQLITE_BACKUP_DIR=directory;
  assert.match(ok("pilot-db","upgrade"),/Migrations applied: 1/);
  verifyPilot(env);
  assert.match(ok("pilot-db","upgrade"),/Migrations applied: 0/);
  const copies=readdirSync(backups);
  assert.equal(copies.length,1);
  for (const [path,count] of [[join(backups,copies[0]),files.length-1],[env.SQLITE_PATH,files.length]]){
    const check=new DatabaseSync(path,{readOnly:true});
    assert.equal(check.prepare("SELECT count(*) n FROM _schema_migrations").get().n,count);
    assert.equal(check.prepare("SELECT name FROM companies").get().name,"Fixture");
    check.close();
  }
});

test("disk-backed pilot restores two companies, verifies login, isolation, saved calculation and order replay",async t=>{
  const {env,state,ok}=fixture(t);
  ok("pilot-db","init");
  const http=globalThis.fetch;
  let token,base,cookie="",server;
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(url,"https://api.resend.com/emails");
    token=JSON.parse(options.body).html.match(/verify_email=([^"]+)/)[1];
    return Response.json({id:"simulated"});
  });
  async function boot(){
    verifyPilot(env);
    server=createAppServer({env:{...env,RESEND_API_KEY:"fixture",EMAIL_FROM:"test@example.test"}});
    await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
    base="http://127.0.0.1:"+server.address().port;
    assert.equal((await api("health")).ok,true);
    for(const file of ["","auth.html","quote.html","landing.html","estimate.html"]){
      const response=await http(base+"/"+file);
      assert.equal(response.status,200);
      await response.text();
    }
  }
  async function stop(){
    if(server?.listening)await new Promise(resolve=>server.close(resolve));
  }
  async function api(path,body,expected) {
    const response=await http(base+"/api/"+path,{method:body?"POST":"GET",
      headers:{origin,cookie,"content-type":"application/json"},body:JSON.stringify(body)});
    if(response.headers.has("set-cookie")) cookie=response.headers.get("set-cookie").split(";")[0];
    const data=await response.json();
    assert.ok(expected ? response.status===expected : response.ok,path+" "+response.status+" "+(data.error||""));
    return data;
  }
  const account=name=>({companyName:name,fullName:"Tester",email:name+"@example.test",password:"synthetic-passphrase-"+name});
  async function signup(name){
    cookie="";token=undefined;
    await api("auth/register",account(name),202);
    assert.ok(token);
    await api("auth/verify",{token});
    return (await api("auth/me")).companies[0].companyId;
  }
  try{
    await boot();
    const companyId=await signup("first");
    const {customer}=await api("customers",{companyId,name:"Тестовый клиент",city:"Тест"});
    const {calculation}=await api("calculations",{companyId,customerId:customer.id,area:50,type:"regular",windowsCount:2,extras:{windows:true}});
    const input={companyId,calculationId:calculation.id,customerId:customer.id,address:"Тест",idempotencyKey:crypto.randomUUID()};
    const {order}=await api("orders",input,201);
    const other=await signup("second");
    assert.notEqual(other,companyId);
    await api("orders?companyId="+companyId,undefined,403);
    const backup=JSON.parse(ok("backup-sqlite")).path;
    await stop();
    const recovered=join(state,"restored.sqlite");
    ok("restore-sqlite",backup,recovered);
    env.SQLITE_PATH=recovered;
    cookie="";
    await boot();
    await api("auth/login",account("second"));
    await api("orders?companyId="+companyId,undefined,403);
    assert.equal((await api("orders?companyId="+other)).orders.length,0);
    await api("auth/logout",{});
    await api("auth/login",account("first"));
    const orders=(await api("orders?companyId="+companyId)).orders;
    assert.equal(orders.length,1);
    assert.equal(orders[0].id,order.id);
    assert.equal(orders[0].priceAmount,calculation.totalAmount);
    assert.equal((await api("orders",input,200)).order.id,order.id);
    assert.equal((await api("orders?companyId="+companyId)).orders.length,1);
  }finally{ await stop(); }
});

test("pilot checks are offline by default, redact settings and require both invite-only endpoints",async t=>{
  const {inspectPilot}=await import("../scripts/pilot-ready.mjs");
  const {env,ok}=fixture(t);
  ok("pilot-db","init");
  Object.assign(env,{HOST:"127.0.0.1",PORT:"3000",OWNER_SIGNUP:"invite",MAIL_PROVIDER:"postbox",
    EMAIL_FROM:"sender@example.test",POSTBOX_AUTH:"vm",SQLITE_MIN_FREE_GB:"0"});
  const calls=[];
  let policy="invite";
  const request=async(url,options)=>{
    calls.push([url,options.redirect]);
    return url.endsWith("/me")?Response.json({authenticated:false,ownerSignup:policy},{status:401}):
      Response.json({ok:true,database:"connected"});
  };
  const offline=await inspectPilot(env,false,request);
  assert.equal(offline.length,6);
  assert.ok(offline.every(c=>c.ok),JSON.stringify(offline));
  assert.equal(calls.length,0);
  assert.ok((await inspectPilot(env,true,request)).every(c=>c.ok));
  assert.deepEqual(calls,["http://127.0.0.1:3000",origin].flatMap(base=>
    ["/api/health","/api/auth/me"].map(path=>[base+path,"error"])));
  policy="open";
  assert.equal((await inspectPilot(env,true,request)).filter(c=>!c.ok).length,2);
  calls.length=0;
  const bad=await inspectPilot({...env,APP_ORIGIN:"http://bad",HOST:"0.0.0.0",MAIL_PROVIDER:"off",
    OWNER_SIGNUP:"open",RESEND_API_KEY:"secret-test",SQLITE_BACKUP_DIR:"relative"},true,request);
  assert.equal(bad.filter(c=>!c.ok).length,7);
  assert.equal(calls.length,0);
  assert.doesNotMatch(JSON.stringify(bad),/secret-test|sender@|app.sqlite/);
});
