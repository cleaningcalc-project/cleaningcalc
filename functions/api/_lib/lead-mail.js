import {deliverMail,mailConfigured} from "./mail-delivery.js";
import {getEmailOrigin} from "./email.js";
import {leadMode} from "./lead-mode.js";
import {rateLimit} from "./auth.js";

export function mailReady(request,env){
 return Boolean(env.LEAD_EMAILS==="enabled" && leadMode(request,env)==="enabled" &&
  mailConfigured(env) && env.APP_ORIGIN && getEmailOrigin(request,env) &&
  !new URL(request.url).hostname.endsWith(".pages.dev") &&
  new URL(request.url).origin===env.APP_ORIGIN);
}

export async function notifyOwners(request,env,companyId,leadId){
 if(!mailReady(request,env))return;
 const {results}=await env.DB.prepare(`SELECT u.id,u.email FROM lead_mail_preferences p
  JOIN users u ON u.id=p.user_id
  JOIN company_memberships m ON m.company_id=p.company_id AND m.user_id=p.user_id
  WHERE p.company_id=? AND p.enabled=1 AND m.role='owner' AND m.is_active=1
   AND u.email_verified_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM calculator_leads l WHERE l.company_id=p.company_id AND l.id=? AND l.handled_at IS NULL
   )`).bind(companyId,leadId).all();
 const link=env.APP_ORIGIN+"/?page=customers&companyId="+encodeURIComponent(companyId);
 for(const owner of results){
  if(!await rateLimit(env.DB,request,"lead-email",6,900,owner.id))continue;
  const accepted=await deliverMail(env,{
   to:[owner.email],subject:"КлинингКальк — новая заявка на звонок",
   text:"Клиент оставил заявку через калькулятор. Войдите в кабинет, чтобы посмотреть расчёт и контакты.\n\n"+link+
    "\n\nОтключить письма можно в разделе «Мой кабинет»."
  },{key:"lead-"+leadId+"-"+owner.id,timeout:6000});
  if(!accepted)console.error("Lead notification unavailable");
 }
}
