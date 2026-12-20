import {spawnSync} from "node:child_process";
import {chmodSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from "node:fs";
import {basename,join,resolve} from "node:path";
import {parseEnv} from "node:util";
import {fileURLToPath,pathToFileURL} from "node:url";
import {once} from "node:events";
import {createServer} from "node:net";

process.umask(0o077);
const source=resolve(fileURLToPath(new URL("../",import.meta.url)));
const [target,mode="--check",revision,...extra]=process.argv.slice(2);
const rollback=mode==="--rollback-stopped";
if(!target||!["--check","--apply-stopped","--rollback-stopped"].includes(mode)||extra.length||
   (rollback?!/^previous-[A-Za-z0-9]{6}$/.test(revision||""):revision!==undefined))
  throw Error("Use an installation path and --check, --apply-stopped or --rollback-stopped previous-XXXXXX");
function privatePath(path,dir=true){
  const stat=lstatSync(path);
  if(realpathSync(path)!==path||stat.uid!==process.getuid()||(stat.mode&0o077)||
     !(dir?stat.isDirectory():stat.isFile()))throw Error("Expected private installation owned by this user");
  return path;
}
privatePath(target);
const app=privatePath(join(target,"app"));
const config=privatePath(join(target,"pilot.env"),false);
const state=privatePath(join(target,"state"));
const backups=privatePath(join(target,"backups"));
const db=privatePath(join(state,"cleaningcalc.sqlite"),false);
const env=parseEnv(readFileSync(config,"utf8"));
if(env.SQLITE_PATH!==db||env.SQLITE_BACKUP_DIR!==backups||env.NODE_ENV!=="production"||
   env.HOST!=="127.0.0.1"||env.PORT!=="3000")throw Error("Expected standard pilot-install layout");
if(source===target||source.startsWith(target+"/"))throw Error("Run from a separate unpacked release");
const candidate=rollback?privatePath(join(privatePath(join(target,revision)),"app")):source;
const lock=join(target,".update-lock");
function run(cwd,cmd,args,settings={}){
  const result=spawnSync(cmd,args,{cwd,env:{PATH:process.env.PATH,...settings},encoding:"utf8",timeout:180000});
  if(result.status!==0)throw Error("Failed: "+args[0]+". Check installation, disk and release compatibility.");
  return result.stdout;
}
async function probe(code,file){
  const load=name=>import(pathToFileURL(join(code,"server",name+".js")));
  const {createAppServer,validateProductionOrigins}=await load("http-server");
  const {verifyPilot}=await load("pilot-db");
  const local={NODE_ENV:"production",APP_ORIGIN:env.APP_ORIGIN,PUBLIC_ORIGIN:env.PUBLIC_ORIGIN,
    OWNER_SIGNUP:env.OWNER_SIGNUP,SQLITE_PATH:file,MAIL_PROVIDER:"off",
    SIGNUP_TRIAL_PLAN:env.SIGNUP_TRIAL_PLAN,SIGNUP_TRIAL_DAYS:env.SIGNUP_TRIAL_DAYS};
  validateProductionOrigins(local);
  if(env.MAIL_PROVIDER!=null&&env.MAIL_PROVIDER!=="off"){
    const {mailConfigured}=await import(pathToFileURL(join(code,"functions/api/_lib/mail-delivery.js")));
    if(!mailConfigured({...env,NODE_RUNTIME:"1"}))throw Error("Incompatible mail settings");
  }
  verifyPilot(local);
  const server=createAppServer({env:local});
  try{
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const get=path=>fetch("http://127.0.0.1:"+server.address().port+path,
      {redirect:"error",signal:AbortSignal.timeout(5000)});
    const health=await (await get("/api/health")).json();
    if(health.ok!==true||health.database!=="connected")throw Error("Database probe failed");
    for(const path of ["/","/auth.html"]){
      const res=await get(path);
      if(!res.ok||!(await res.text()).includes("КлинингКальк"))throw Error("Page check failed");
    }
    const session=await get("/api/auth/me");
    const data=await session.json();
    if(session.status!==401||data.authenticated!==false||(data.ownerSignup??"open")!==(env.OWNER_SIGNUP??"open"))
      throw Error("Registration policy changed");
  }finally{if(server.listening)await new Promise(done=>server.close(done));}
}
mkdirSync(lock);
let stage,retain=false;
const guard=createServer(socket=>socket.destroy());
try{
  if(mode!=="--check"){
    guard.listen(3000,"127.0.0.1");
    await once(guard,"listening");
  }
  stage=mkdtempSync(join(target,".update-"));
  const archive=join(stage,"release.tar.gz"),code=join(stage,"app"),copy=join(stage,"check.sqlite");
  const bundle=JSON.parse(run(candidate,process.execPath,["scripts/pilot-bundle.mjs",archive]));
  mkdirSync(code);
  run(stage,"tar",["-xzf",archive,"--no-same-owner","-C",code]);
  chmodSync(code,0o700);
  const snapshot=JSON.parse(run(app,process.execPath,["scripts/backup-sqlite.mjs"],
    {SQLITE_PATH:db,SQLITE_BACKUP_DIR:backups}));
  run(code,process.execPath,["scripts/restore-sqlite.mjs",snapshot.path,copy]);
  await probe(code,copy);
  const report={mode,backup:snapshot.backup,sha256:bundle.sha256,rehearsal:"passed"};
  if(mode!=="--check"){
    const previous=mkdtempSync(join(target,"previous-"));
    report.previous=basename(previous);
    writeFileSync(join(lock,"previous"),report.previous,{flag:"wx"});
    renameSync(app,join(previous,"app"));
    retain=true;
    try{
      renameSync(code,app);
    }catch(error){
      renameSync(join(previous,"app"),app);
      retain=false;
      throw error;
    }
    retain=false;
    report.installed=true;
  }
  console.log(JSON.stringify(report));
}finally{
  if(guard.listening)guard.close();
  if(!retain){
    if(stage)rmSync(stage,{recursive:true,force:true});
    rmSync(lock,{recursive:true,force:true});
  }else console.error("Installation interrupted. See .update-lock/previous before restarting.");
}
