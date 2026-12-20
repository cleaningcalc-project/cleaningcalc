import {getSession,json,sameOrigin,readJson} from "./_lib/auth.js";
import {mailReady} from "./_lib/lead-mail.js";

const owner=`EXISTS(SELECT 1 FROM company_memberships m JOIN users u ON u.id=m.user_id
 WHERE m.company_id=? AND m.user_id=? AND m.is_active=1 AND m.role='owner'
 AND u.email_verified_at IS NOT NULL)`;

async function preferences({request,env},write){
 if(write&&!sameOrigin(request))return json({error:"invalid_origin"},403);
 if(!env.DB)return json({error:"service_unavailable"},503);
 const user=await getSession(request,env.DB);
 if(!user)return json({error:"unauthorized"},401);
 const id=new URL(request.url).searchParams.get("companyId");
 if(!id)return json({error:"invalid_company"},400);
 const args=[id,user.id,id,user.id];
 const ready=mailReady(request,env);
 let row;
 if(write){
  const body=await readJson(request);
  if(typeof body?.enabled!=="boolean")return json({error:"invalid_preference"},400);
  if(body.enabled&&!ready)return json({error:"mail_unavailable"},503);
  row=await env.DB.prepare(`INSERT INTO lead_mail_preferences(company_id,user_id,enabled)
   SELECT ?,?,? WHERE ${owner} ON CONFLICT(company_id,user_id) DO UPDATE SET
   enabled=excluded.enabled,updated_at=unixepoch() RETURNING enabled`)
   .bind(id,user.id,Number(body.enabled),id,user.id).first();
 }else{
  row=await env.DB.prepare(`SELECT COALESCE((SELECT enabled FROM lead_mail_preferences
   WHERE company_id=? AND user_id=?),0) AS enabled WHERE ${owner}`).bind(...args).first();
 }
 return row?json({ready,enabled:Boolean(row.enabled)}):json({error:"forbidden"},403);
}
export const onRequestGet=ctx=>preferences(ctx,false);
export const onRequestPut=ctx=>preferences(ctx,true);
