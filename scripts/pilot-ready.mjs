import {spawnSync} from "node:child_process";
import {lstatSync,readFileSync} from "node:fs";
import {isAbsolute} from "node:path";
import {parseEnv} from "node:util";
import {fileURLToPath,pathToFileURL} from "node:url";
import {verifyPilot} from "../server/pilot-db.js";
import {validateProductionOrigins} from "../server/http-server.js";
import {mailConfigured} from "../functions/api/_lib/mail-delivery.js";

const root=fileURLToPath(new URL("../",import.meta.url));
export async function inspectPilot(env,live=false,request=fetch){
  const checks=[];
  async function check(name,run,hint){
    let ok=false;
    try {ok=await run()===true;} catch {}
    checks.push({name,ok,...(ok?{}:{hint})});
    return ok;
  }
  const origin=await check("Домен",()=>Boolean(validateProductionOrigins(env)),
    "Укажите один и тот же HTTPS-адрес в APP_ORIGIN и PUBLIC_ORIGIN.");
  const local=await check("Сервер",()=>env.NODE_ENV==="production"&&env.HOST==="127.0.0.1"&&env.PORT==="3000",
    "Сверьте NODE_ENV=production, HOST=127.0.0.1 и PORT=3000 с конфигурацией Nginx.");
  await check("Регистрация",()=>env.OWNER_SIGNUP==="invite","Задайте OWNER_SIGNUP=invite и перезапустите службу.");
  await check("База",()=>{verifyPilot(env);return true;},"Проверьте SQLITE_PATH, права и состояние базы через pilot:check.");
  await check("Резервная копия",()=>{
    if(!isAbsolute(env.SQLITE_BACKUP_DIR||""))return false;
    const dir=lstatSync(env.SQLITE_BACKUP_DIR);
    if(!dir.isDirectory()||(dir.mode&0o077))return false;
    return spawnSync(process.execPath,["scripts/check-sqlite-backup-health.mjs"],{
      cwd:root,timeout:60000,env:{SQLITE_BACKUP_DIR:env.SQLITE_BACKUP_DIR,
        SQLITE_BACKUP_MAX_AGE_HOURS:env.SQLITE_BACKUP_MAX_AGE_HOURS||"26",
        SQLITE_MIN_FREE_GB:env.SQLITE_MIN_FREE_GB||"1"}
    }).status===0;
  },"Проверьте каталог копий, свежесть, целостность и свободное место через db:check-backup-health.");
  await check("Настройки почты",()=>mailConfigured({...env,NODE_RUNTIME:"1"}),
    "Настройте отправителя по инструкции deploy/PILOT.md и перезапустите службу.");
  if(live){
    async function probe(base){
      const get=path=>request(base+path,{redirect:"error",credentials:"omit",cache:"no-store",signal:AbortSignal.timeout(5000)});
      const health=await get("/api/health");
      if(health.status!==200)return false;
      const data=await health.json();
      if(data.ok!==true||data.database!=="connected")return false;
      const me=await get("/api/auth/me");
      if(me.status!==401)return false;
      const policy=await me.json();
      return policy.authenticated===false&&policy.ownerSignup==="invite";
    }
    await check("Локальный доступ",()=>local&&probe("http://127.0.0.1:3000"),
      "Проверьте службу приложения и режим приглашений.");
    await check("Доступ по HTTPS",()=>origin&&probe(env.PUBLIC_ORIGIN),
      "Проверьте DNS, сертификат, доступ с сервера, Nginx и режим приглашений.");
  }
  return checks;
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const args=process.argv.slice(2);
  if(args.length>1||(args.length&&args[0]!=="--live")){
    console.error("Используйте npm run pilot:ready или npm run pilot:ready -- --live");
    process.exitCode=2;
  }else{
    try{
      const path=new URL("../../pilot.env",import.meta.url);
      const stat=lstatSync(path);
      if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077))throw Error();
      const checks=await inspectPilot(parseEnv(readFileSync(path,"utf8")),args.length===1);
      for(const c of checks)console.log(c.ok?"✓ "+c.name:"✗ "+c.name+". "+c.hint);
      if(!args.length)console.log("Сеть не проверялась. Для проверки доступа выполните npm run pilot:ready -- --live");
      console.log("Письма не отправлялись. Доставку проверьте отдельно.");
      if(checks.some(c=>!c.ok))process.exitCode=1;
    }catch{
      console.error("Проверьте файл ../pilot.env, владельца и права 0600.");
      process.exitCode=2;
    }
  }
}
