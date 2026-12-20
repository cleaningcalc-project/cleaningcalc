import {getEmailOrigin} from "./email.js";

const mailbox = value => typeof value==="string" && value.length<=254 &&
  /^[^\s@,;<>\x00-\x1f]+@[^\s@,;<>\x00-\x1f]+\.[^\s@,;<>\x00-\x1f]+$/.test(value);
const credential = value => typeof value==="string" && /^[!-~]{1,8192}$/.test(value);

export function mailConfigured(env) {
  if (typeof env.EMAIL_FROM!=="string" || !env.EMAIL_FROM.trim() || /[\r\n]/.test(env.EMAIL_FROM)) return false;
  const provider=env.MAIL_PROVIDER ?? "resend";
  if (provider==="resend") return credential(env.RESEND_API_KEY);
  if (provider!=="postbox" || !mailbox(env.EMAIL_FROM) || !env.APP_ORIGIN ||
      !getEmailOrigin(null,env)) return false;
  if (env.POSTBOX_AUTH==="vm") return env.NODE_RUNTIME==="1" && !env.POSTBOX_IAM_TOKEN;
  return (env.POSTBOX_AUTH ?? "token")==="token" && credential(env.POSTBOX_IAM_TOKEN);
}

// Accept only the standard attached service account, explicitly enabled on Node.
// No token or endpoint is taken from a request, a company profile or a mail body.
const sessions=new WeakMap();
async function vmToken(env) {
  const prior=sessions.get(env);
  if (prior?.pending) return prior.pending;
  if (prior?.expires>Date.now()) return prior.token;
  const session={};
  sessions.set(env,session);
  session.pending=(async()=>{
    const response=await fetch("http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token",{
      headers:{"Metadata-Flavor":"Google"},signal:AbortSignal.timeout(2000),redirect:"error"
    });
    if (!response.ok) throw Error("No service account");
    const {access_token,expires_in}=await response.json();
    if (!credential(access_token) || !Number.isFinite(expires_in) || expires_in<=0) throw Error("Invalid service account response");
    session.token=access_token;
    session.expires=Date.now()+Math.max(0,Math.min(expires_in-60,3600))*1000;
    return access_token;
  })();
  try { return await session.pending; }
  finally { delete session.pending; }
}

async function postbox(env,message,signal) {
  const token=env.POSTBOX_AUTH==="vm" ? await vmToken(env) : env.POSTBOX_IAM_TOKEN;
  const body=message.html ? {Html:{Data:message.html,Charset:"UTF-8"}} : {Text:{Data:message.text,Charset:"UTF-8"}};
  const response=await fetch("https://postbox.cloud.yandex.net/v2/email/outbound-emails",{
    method:"POST",signal,redirect:"error",
    headers:{"Content-Type":"application/json","X-YaCloud-SubjectToken":token},
    body:JSON.stringify({
      FromEmailAddress:env.EMAIL_FROM,
      Destination:{ToAddresses:message.to},
      Content:{Simple:{Subject:{Data:message.subject,Charset:"UTF-8"},Body:body}}
    })
  });
  if (response.status===401 && sessions.get(env)?.token===token) sessions.delete(env);
  if (!response.ok) return false;
  const data=await response.json();
  return typeof data.MessageId==="string" && data.MessageId.trim().length>0;
}

// A positive result means provider acceptance only. Never log response bodies,
// credentials, recipients or links. Never retry through a different provider.
export async function deliverMail(env,message,{key,timeout=10000}={}) {
  if (!mailConfigured(env) || !Array.isArray(message.to) || message.to.length!==1 ||
      !mailbox(message.to[0]) || !message.subject || /[\r\n]/.test(message.subject) ||
      !(message.html||message.text)) return false;
  const signal=AbortSignal.timeout(timeout);
  try {
    if (env.MAIL_PROVIDER==="postbox") return await postbox(env,message,signal);
    const response=await fetch("https://api.resend.com/emails",{
      method:"POST",signal,redirect:"error",
      headers:{authorization:"Bearer "+env.RESEND_API_KEY,"content-type":"application/json",
        ...(key ? {"Idempotency-Key":key} : {})},
      body:JSON.stringify({...message,from:env.EMAIL_FROM})
    });
    return response.ok;
  } catch { return false; }
}
