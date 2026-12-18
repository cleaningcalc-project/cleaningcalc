import {getEmailOrigin} from "./email.js";
import {leadMode} from "./lead-mode.js";
import {rateLimit} from "./auth.js";

export function mailReady(request,env){
 return Boolean(env.LEAD_EMAILS==="enabled" && leadMode(request,env)==="enabled" &&
  env.RESEND_API_KEY && env.EMAIL_FROM && env.APP_ORIGIN && getEmailOrigin(request,env) &&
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
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),6000);
  try{
   const response=await fetch("https://api.resend.com/emails",{
    method:"POST",signal:controller.signal,redirect:"error",
    headers:{"content-type":"application/json",authorization:"Bearer "+env.RESEND_API_KEY,
     "Idempotency-Key":"lead-"+leadId+"-"+owner.id},
    body:JSON.stringify({from:env.EMAIL_FROM,to:[owner.email],subject:"КлинингКальк — новая заявка на звонок",
     text:"Клиент оставил заявку через калькулятор. Войдите в кабинет, чтобы посмотреть расчёт и контакты.\n\n"+link+
      "\n\nОтключить письма можно в разделе «Мой кабинет»."})
   });
   if(!response.ok)console.error("Lead notification rejected",response.status);
  }catch{console.error("Lead notification unavailable");}
  finally{clearTimeout(timer);}
 }
}
