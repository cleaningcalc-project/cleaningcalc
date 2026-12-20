import {spawnSync} from "node:child_process";
import {chmodSync,lstatSync,mkdirSync,readFileSync,realpathSync,rmSync,unlinkSync,writeFileSync} from "node:fs";
import {dirname,join,resolve} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {homedir} from "node:os";
import {once} from "node:events";
import {parseEnv} from "node:util";
import {validateProductionOrigins} from "../server/http-server.js";

const source=fileURLToPath(new URL("../",import.meta.url));
const [origin,requested,...rest]=process.argv.slice(2);
const enable=rest.length===1 && rest[0]==="--enable";
if(process.platform!=="linux" || !requested || (rest.length&&!enable))
  throw Error("Usage: node scripts/pilot-install.mjs https://pilot.example.ru /absolute/new-directory [--enable]");
if(process.getuid()===0)throw Error("Run under a dedicated unprivileged account");
validateProductionOrigins({APP_ORIGIN:origin,PUBLIC_ORIGIN:origin});
if(!/^https:\/\/[a-z0-9.-]+$/.test(origin) || origin.length>261 ||
   origin.slice(8).split(".").some(part=>!part||part.length>63||part.startsWith("-")||part.endsWith("-")))
  throw Error("Expected an HTTPS host without port or path");
const target=resolve(requested);
const validPath=value=>/^\/[A-Za-z0-9_./-]+$/.test(value);
if(target!==requested || !validPath(target) || !validPath(process.execPath) ||
   target==="/" || realpathSync(dirname(target))!==dirname(target))throw Error("Use a canonical absolute Linux path without spaces");
if(lstatSync(target,{throwIfNoEntry:false}))throw Error("Refusing to overwrite an existing installation");
process.umask(0o077);
const code=join(target,"app"),state=join(target,"state"),backups=join(target,"backups");
const config=join(target,"pilot.env"),units=join(target,"units"),archive=join(target,"release.tar.gz");
const node=process.execPath;
const dbEnv={SQLITE_PATH:join(state,"cleaningcalc.sqlite"),SQLITE_BACKUP_DIR:backups};
const env={NODE_ENV:"production",HOST:"127.0.0.1",PORT:"3000",PUBLIC_ORIGIN:origin,APP_ORIGIN:origin,MAIL_PROVIDER:"off",OWNER_SIGNUP:"invite",...dbEnv};
const names=["cleaningcalc-pilot.service","cleaningcalc-pilot-backup.service","cleaningcalc-pilot-backup.timer"];
const userUnits=join(process.env.XDG_CONFIG_HOME||join(homedir(),".config"),"systemd/user");

function command(bin,args,cwd=source,environment={PATH:process.env.PATH}){
  const result=spawnSync(bin,args,{cwd,env:environment,encoding:"utf8",timeout:180000});
  if(result.status!==0)throw Error(result.error?.message||result.stderr||result.stdout||"Command failed: "+bin);
  return result.stdout;
}
function systemctl(...args){
  return command("systemctl",["--user",...args],source,process.env);
}
function write(file,contents){writeFileSync(file,contents,{mode:0o600,flag:"wx"});}
function writeUnits(){
  const common=`WorkingDirectory=${code}
UMask=0077
NoNewPrivileges=true
`;
  write(join(units,names[0]),`[Unit]
Description=CleaningCalc private pilot
StartLimitIntervalSec=60
StartLimitBurst=5
[Service]
${common}EnvironmentFile=${config}
ExecStart=${node} server/http-server.js
Restart=on-failure
RestartSec=5
TimeoutStopSec=30
[Install]
WantedBy=default.target
`);
  write(join(units,names[1]),`[Unit]
Description=CleaningCalc verified local snapshot
[Service]
Type=oneshot
${common}Environment=SQLITE_PATH=${dbEnv.SQLITE_PATH}
Environment=SQLITE_BACKUP_DIR=${backups}
ExecStart=${node} scripts/backup-sqlite.mjs
ExecStartPost=${node} scripts/check-sqlite-backup-health.mjs
`);
  write(join(units,names[2]),`[Unit]
Description=CleaningCalc daily local snapshot
[Timer]
OnCalendar=*-*-* 02:15:00
Persistent=true
RandomizedDelaySec=5m
Unit=${names[1]}
[Install]
WantedBy=timers.target
`);
}
async function health(port){
  const res=await fetch("http://127.0.0.1:"+port+"/api/health",{redirect:"error",signal:AbortSignal.timeout(3000)});
  const data=await res.json();
  if(!res.ok||data.ok!==true||data.database!=="connected")throw Error("Pilot health check failed");
}
async function probe(){
  const configEnv=parseEnv(readFileSync(config,"utf8"));
  const {createAppServer}=await import(pathToFileURL(join(code,"server/http-server.js")));
  const {verifyPilot}=await import(pathToFileURL(join(code,"server/pilot-db.js")));
  verifyPilot(configEnv);
  const server=createAppServer({env:configEnv});
  try {
    server.listen(enable?3000:0,"127.0.0.1");
    await once(server,"listening");
    await health(server.address().port);
  } finally {
    if(server.listening)await new Promise(resolve=>server.close(resolve));
  }
}
function checkUserManager(){
  systemctl("show","--property=Version");
  for(const name of names){
    if(lstatSync(join(userUnits,name),{throwIfNoEntry:false}) ||
       systemctl("show","--property=LoadState","--value",name).trim()!=="not-found")
      throw Error("Existing systemd unit: "+name);
  }
}
async function activate(){
  const installed=[];
  let attempted=false;
  try {
    mkdirSync(userUnits,{recursive:true});
    for(const name of names){
      const link=join(userUnits,name);
      write(link,readFileSync(join(units,name)));
      installed.push([link,lstatSync(link)]);
    }
    systemctl("daemon-reload");
    attempted=true;
    systemctl("enable","--now",names[0],names[2]);
    for(let i=0;i<30;i++){
      await new Promise(resolve=>setTimeout(resolve,300));
      try {
        systemctl("is-active","--quiet",names[0]);
        systemctl("is-active","--quiet",names[2]);
        await health(3000);
        return;
      } catch {}
    }
    throw Error("User services did not become ready");
  } catch(error) {
    if(attempted){
      try {systemctl("disable","--now",names[0],names[2]);}
      catch {console.error("Inspect the user services before retrying");}
    }
    for(const [path,stat] of installed){
      const current=lstatSync(path,{throwIfNoEntry:false});
      if(current?.dev===stat.dev && current.ino===stat.ino)unlinkSync(path);
    }
    try {systemctl("daemon-reload");}catch {}
    throw error;
  }
}
if(enable)checkUserManager();
mkdirSync(target,{mode:0o700});
let prepared=false;
try {
  for(const path of [code,state,backups,units])mkdirSync(path,{mode:0o700});
  const release=JSON.parse(command(node,["scripts/pilot-bundle.mjs",archive]));
  command("tar",["-xzf",archive,"--no-same-owner"],code);
  chmodSync(code,0o700);
  write(config,Object.entries(env).map(([k,v])=>k+"="+v+"\n").join(""));
  const proxy=readFileSync(join(code,"deploy/nginx/cleaningcalc.conf.example"),"utf8")
    .replaceAll("app.example.ru",new URL(origin).hostname);
  write(join(target,"cleaningcalc.nginx.conf"),proxy);
  writeUnits();
  command(node,["scripts/pilot-db.mjs","init"],code,dbEnv);
  command(node,["scripts/check-sqlite-backup-health.mjs"],code,dbEnv);
  await probe();
  prepared=true;
  if(enable)await activate();
  console.log(JSON.stringify({target,sha256:release.sha256,health:"connected",backup:"verified",
    services:enable?"started":"prepared",mail:"off",publicProxy:false}));
} catch(error) {
  if(!prepared)rmSync(target,{recursive:true,force:true});
  else console.error("Installation retained for inspection at "+target);
  throw error;
}
