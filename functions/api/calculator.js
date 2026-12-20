import {leadMode} from "./_lib/lead-mode.js";
import {json,getSession,randomToken,sameOrigin,readJson,rateLimit} from "./_lib/auth.js";

const owner = `EXISTS (SELECT 1 FROM company_memberships m WHERE m.company_id = ?
 AND m.user_id = ? AND m.role = 'owner' AND m.is_active = 1)`;

function prices(raw, keys, min) {
 const source=JSON.parse(raw);
 const result={};
 for(const key of keys){
  const value=source[key];
  if(!Number.isInteger(value)||value<min||value>100000)throw Error();
  result[key]=value;
 }
 return result;
}

export async function onRequestGet({request,env}) {
 const db=env.DB;
 if(!db)return json({error:"service_unavailable"},503);
 const key=request.headers.get("X-Calculator-Key");
 if(key!==null){
  const unavailable=()=>json({error:"unavailable"},404);
  if(!/^[A-Za-z0-9_-]{43}$/.test(key))return unavailable();
  const row=await db.prepare(`SELECT c.name,c.city,c.phone,s.rates_json,s.extras_json
   FROM company_calculators p JOIN companies c ON c.id=p.company_id
   JOIN company_settings s ON s.company_id=c.id WHERE p.public_key=?`).bind(key).first();
  if(!row)return unavailable();
  try{
   const mode=leadMode(request,env);
   return json({...(mode?{leadMode:mode}:{}),name:row.name,city:row.city,phone:row.phone,
    rates:prices(row.rates_json,["regular","general","after"],1),
    extras:prices(row.extras_json,["windows","fridge","oven","balcony","ironing","supplies"],0)});
  }catch{return json({error:"invalid_prices"},503);}
 }
 const user=await getSession(request,db);
 if(!user)return json({error:"unauthorized"},401);
 const id=new URL(request.url).searchParams.get("companyId");
 if(!id)return json({error:"invalid_company"},400);
 const row=await db.prepare(`SELECT p.public_key AS linkKey,c.name,c.city,c.phone
  FROM companies c LEFT JOIN company_calculators p ON p.company_id=c.id
  WHERE c.id=? AND ${owner}`).bind(id,id,user.id).first();
 return row?json(row):json({error:"forbidden"},403);
}

export async function onRequestPost({request,env}){
 const db=env.DB;
 if(!db)return json({error:"service_unavailable"},503);
 if(!sameOrigin(request))return json({error:"invalid_origin"},403);
 const user=await getSession(request,db);
 if(!user)return json({error:"unauthorized"},401);
 const body=await readJson(request);
 const id=body?.companyId;
 if(typeof id!=="string"||!id||!["publish","revoke"].includes(body.action))return json({error:"invalid_request"},400);
 if(!await db.prepare(`SELECT 1 WHERE ${owner}`).bind(id,user.id).first())return json({error:"forbidden"},403);
 if(!await rateLimit(db,request,"calculator-links",30,900,user.id))return json({error:"too_many_requests"},429);
 if(body.action==="publish"){
  const row=await db.prepare(`INSERT INTO company_calculators(company_id,public_key)
   SELECT ?,? WHERE ${owner} AND EXISTS(SELECT 1 FROM company_settings WHERE company_id=?)
   ON CONFLICT(company_id) DO NOTHING RETURNING public_key AS linkKey`)
   .bind(id,randomToken(32),id,user.id,id).first();
  return row?json(row):json({error:"refresh_required"},409);
 }
 if(typeof body.linkKey!=="string")return json({error:"invalid_request"},400);
 const old=await db.prepare(`DELETE FROM company_calculators WHERE company_id=? AND public_key=? AND ${owner}
  RETURNING company_id`).bind(id,body.linkKey,id,user.id).first();
 return old?json({linkKey:null}):json({error:"refresh_required"},409);
}
