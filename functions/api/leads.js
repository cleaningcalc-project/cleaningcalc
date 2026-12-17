import {json,getSession,readJson,sameOrigin,rateLimit} from "./_lib/auth.js";
import {notifyOwners,mailReady} from "./_lib/lead-mail.js";
import {leadMode} from "./_lib/lead-mode.js";

const permitted = `EXISTS (SELECT 1 FROM company_memberships m WHERE m.user_id=?
 AND m.company_id=calculator_leads.company_id AND m.is_active=1
 AND m.role IN ('owner','administrator','manager'))`;
const int=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
const invalid=()=>json({error:"invalid_lead"},400);
const changed=()=>json({error:"refresh_estimate"},409);
// SQLite NOCASE folds ASCII only. Bind a literal substring pattern with explicit letter pairs.
function namePattern(name){
 let pattern="*";
 for(const ch of name){
  if(/[её]/iu.test(ch))pattern+="[еЕёЁ]";
  else if(/[а-яa-z]/iu.test(ch))pattern+="["+ch.toLowerCase()+ch.toUpperCase()+"]";
  else if("*?[".includes(ch))pattern+="["+ch+"]";
  else pattern+=ch;
 }
 return pattern+"*";
}
const services=["windows","fridge","oven","balcony","ironing","supplies"];

export async function onRequestPost({request,env,waitUntil}){
 if(!sameOrigin(request))return json({error:"invalid_origin"},403);
 const db=env.DB,key=request.headers.get("X-Calculator-Key");
 if(!leadMode(request,env)||!key||!/^[A-Za-z0-9_-]{43}$/.test(key))return json({error:"unavailable"},404);
 if(!db)return json({error:"service_unavailable"},503);
 if(!await rateLimit(db,request,"lead-ip",20,900))return json({error:"too_many_requests"},429);
 const body=await readJson(request);
 if(!body||body.consent!==true||typeof body.name!=="string"||typeof body.phone!=="string"||
    typeof body.requestId!=="string"||!/^[a-f0-9-]{36}$/i.test(body.requestId))return invalid();
 const name=body.name.trim(),phone=body.phone.replace(/[ ()-]/g,"");
 const {type,area,rooms,baths,windowsCount,extraKeys,amount}=body;
 if(!name||name.length>60||body.phone.length>32||!/^\+?\d{7,15}$/.test(phone)||
    !["regular","general","after"].includes(type)||!int(area,10,2000)||!int(rooms,0,30)||!int(baths,0,10)||
    !Array.isArray(extraKeys)||extraKeys.length>6||!extraKeys.every(k=>services.includes(k))||
    new Set(extraKeys).size!==extraKeys.length||!(extraKeys.includes("windows")?int(windowsCount,1,100):windowsCount===0))return invalid();
 const row=await db.prepare(`SELECT p.company_id cid,s.rates_json rates,s.extras_json extras
  FROM company_calculators p JOIN company_settings s ON s.company_id=p.company_id WHERE p.public_key=?`).bind(key).first();
 if(!row)return json({error:"unavailable"},404);
 const details=JSON.stringify({type,area,rooms,baths,windowsCount,extraKeys});
 const previous=()=>db.prepare("SELECT contact_name,phone,details,amount FROM calculator_leads WHERE company_id=? AND request_id=?")
  .bind(row.cid,body.requestId).first();
 const existing=await previous();
 const replay=existing=>existing.contact_name===name&&existing.phone===phone&&existing.details===details&&existing.amount===amount?json({accepted:true}):changed();
 if(existing)return replay(existing);
 let total;
 try{
  const rate=JSON.parse(row.rates)[type],extras=JSON.parse(row.extras);
  if(!int(rate,1,100000))return changed();
  total=area*rate+Math.max(0,rooms-2)*250+Math.max(0,baths-1)*350;
  for(const k of extraKeys){
   if(!int(extras[k],0,100000))return changed();
   total+=extras[k]*(k==="windows"?windowsCount:1);
  }
 }catch{return changed();}
 if(total!==amount)return changed();
 if(!await rateLimit(db,request,"lead-company",120,900,row.cid))return json({error:"too_many_requests"},429);
 const saved=await db.prepare(`INSERT INTO calculator_leads(company_id,request_id,contact_name,phone,details,amount)
 SELECT p.company_id,?,?,?,?,? FROM company_calculators p JOIN company_settings s ON s.company_id=p.company_id
 WHERE p.company_id=? AND p.public_key=? AND s.rates_json=? AND s.extras_json=?
 ON CONFLICT(company_id,request_id) DO NOTHING RETURNING id`)
 .bind(body.requestId,name,phone,details,total,row.cid,key,row.rates,row.extras).first();
 if(!saved){
  const concurrent=await previous();
  return concurrent?replay(concurrent):changed();
 }
 if(mailReady(request,env)){
  const notification=notifyOwners(request,env,row.cid,saved.id).catch(()=>console.error("Lead notification failed"));
  if(waitUntil)waitUntil(notification);else await notification;
 }
 return json({accepted:true});
}

async function inbox({request,env},write){
 if(write&&!sameOrigin(request))return json({error:"invalid_origin"},403);
 const db=env.DB;
 if(!db)return json({error:"service_unavailable"},503);
 const user=await getSession(request,db);
 if(!user)return json({error:"unauthorized"},401);
 const params=new URL(request.url).searchParams,id=params.get("companyId");
 if(!id||!await db.prepare(`SELECT 1 FROM company_memberships WHERE company_id=? AND user_id=?
  AND is_active=1 AND role IN ('owner','administrator','manager')`).bind(id,user.id).first())return json({error:"forbidden"},403);
 if(!leadMode(request,env))return json({enabled:false});
 if(!write&&params.get("summary")==="1"){
  const row=await db.prepare(`SELECT COUNT(*) AS pending,MAX(id) AS latest FROM calculator_leads
   WHERE company_id=? AND handled_at IS NULL AND ${permitted}`).bind(id,user.id).first();
  return json({enabled:true,pending:row.pending,latest:row.latest});
 }
 if(write){
  const body=await readJson(request);
  if(!int(body?.id,1,Number.MAX_SAFE_INTEGER)||typeof body.handled!=="boolean")return invalid();
  const saved=await db.prepare(`UPDATE calculator_leads SET handled_at=CASE WHEN ? THEN unixepoch() ELSE NULL END
    WHERE company_id=? AND id=? AND (handled_at IS NULL)=? AND ${permitted}
    AND NOT EXISTS(SELECT 1 FROM orders o WHERE o.company_id=calculator_leads.company_id
      AND o.idempotency_key='calculator-lead:'||calculator_leads.id) RETURNING id`)
    .bind(+body.handled,id,body.id,+body.handled,user.id).first();
  return saved?json({ok:true}):json({error:"refresh_required"},409);
 }
 const before=Number(params.get("before")||Number.MAX_SAFE_INTEGER);
 if(!int(before,1,Number.MAX_SAFE_INTEGER))return invalid();
 const phone=request.headers.get("X-Lead-Phone")||"";
 if(phone&&!/^\d{3,15}$/.test(phone))return invalid();
 const encoded=request.headers.get("X-Lead-Name")||"";
 if(encoded.length>720)return invalid();
 let name;
 try{name=decodeURIComponent(encoded).trim();}catch{return invalid();}
 if(encoded&&(phone||!name||name.length>60||/[\x00-\x1f\x7f]/.test(name)))return invalid();
 const filter=params.get("handled")==="1"?"IS NOT NULL":"IS NULL";
 const {results}=await db.prepare(`SELECT id,contact_name AS name,phone,details,amount,created_at AS createdAt,
 (SELECT o.id FROM orders o WHERE o.company_id=calculator_leads.company_id
  AND o.idempotency_key='calculator-lead:'||calculator_leads.id) AS orderId
 FROM calculator_leads WHERE company_id=? AND id<? AND handled_at ${filter} AND ${name?"contact_name GLOB ?":"instr(phone,?)>0"} AND ${permitted}
 ORDER BY id DESC LIMIT 21`).bind(id,before,name?namePattern(name):phone,user.id).all();
 return json({enabled:true,leads:results.slice(0,20).map(r=>({...r,details:JSON.parse(r.details)})),
  next:results.length>20?results[19].id:null});
}
export const onRequestGet=ctx=>inbox(ctx,false);
export const onRequestPatch=ctx=>inbox(ctx,true);
