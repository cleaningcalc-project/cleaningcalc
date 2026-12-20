import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { openSqliteD1Database } from "../server/d1-adapter.js";
import { deliverMail, mailConfigured } from "../functions/api/_lib/mail-delivery.js";
import { notifyOwners } from "../functions/api/_lib/lead-mail.js";
import { onRequestPost as register } from "../functions/api/auth/register.js";
import { onRequestPost as resend } from "../functions/api/auth/resend-verification.js";
import { onRequestPost as verify } from "../functions/api/auth/verify.js";
import { onRequestPost as requestReset } from "../functions/api/auth/request-password-reset.js";
import { onRequestPost as reset } from "../functions/api/auth/reset-password.js";
import { onRequestPost as login } from "../functions/api/auth/login.js";
import { onRequestPost as invite } from "../functions/api/team/invitations.js";
import { onRequestGet as me } from "../functions/api/auth/me.js";

const endpoint="https://postbox.cloud.yandex.net/v2/email/outbound-emails";
const origin="https://pilot.example.test";
const mail={MAIL_PROVIDER:"postbox",POSTBOX_IAM_TOKEN:"synthetic-token",EMAIL_FROM:"service@example.test",APP_ORIGIN:origin};
const user={email:"owner@example.test",fullName:"Tester",companyName:"Тест",password:"synthetic-long-password"};
const note={to:[user.email],subject:"Проверка",text:"Пример"};

function fixture(t) {
  const DB=openSqliteD1Database();
  t.after(()=>DB.close());
  const dir=new URL("../migrations/",import.meta.url);
  for (const file of readdirSync(dir).filter(f=>f.endsWith(".sql")).sort())
    DB.exec(readFileSync(new URL(file,dir),"utf8"));
  const env={DB,...mail,RESEND_API_KEY:"unused",LEAD_EMAILS:"enabled",CALCULATOR_LEADS:"enabled"};
  const messages=[],urls=[];
  let cookie="";
  const mocked=t.mock.method(globalThis,"fetch",async(url,options)=>{
    urls.push(url);
    const message=JSON.parse(options.body);
    messages.push(message);
    return Response.json({MessageId:"accepted"});
  });
  const request=(body)=>new Request(origin+"/api/test",{method:"POST",
    headers:{origin,cookie,"content-type":"application/json"},body:JSON.stringify(body)});
  async function send(handler,body,status=200){
    const response=await handler({request:request(body),env});
    const result=await response.json();
    assert.equal(response.status,status,handler.name+" "+(result.error||""));
    if(response.headers.has("set-cookie"))cookie=response.headers.get("set-cookie").split(";")[0];
    return result;
  }
  function link(key,recipient=user.email) {
    const message=messages.at(-1);
    assert.deepEqual(message.Destination.ToAddresses,[recipient]);
    assert.equal(message.FromEmailAddress,mail.EMAIL_FROM);
    const url=new URL(message.Content.Simple.Body.Html.Data.match(/href="([^"]+)"/)[1]);
    assert.equal(url.origin,origin);
    assert.ok(url.searchParams.get(key));
    return url.searchParams.get(key);
  }
  return {send,link,env,DB,request,messages,urls,mocked};
}

test("Postbox signup, resend, owner lead alert, invite, reset and session renewal",async t=>{
  const {send,link,env,DB,request,messages,urls,mocked}=fixture(t);
  assert.equal((await send(register,user,202)).verificationEmailSent,true);
  const old=link("verify_email");
  await send(resend,{email:user.email},202);
  await send(verify,{token:old},400);
  const token=link("verify_email");
  await send(verify,{token});
  await send(verify,{token},400);
  const owner=await send(me,{});
  const companyId=owner.companies[0].companyId;
  DB.prepare("INSERT INTO lead_mail_preferences(company_id,user_id,enabled) VALUES(?,?,1)").bind(companyId,owner.user.id).run();
  DB.prepare("INSERT INTO calculator_leads(company_id,request_id,contact_name,phone,details,amount) VALUES(?,'id','Private Name','123456789','{}',100)").bind(companyId).run();
  await notifyOwners(request({}),env,companyId,1);
  const text=messages.at(-1).Content.Simple.Body.Text.Data;
  assert.ok(text.includes(origin+"/?page=customers"));
  assert.doesNotMatch(text,/Private Name|123456789/);
  const email="staff@example.test";
  await send(invite,{companyId,email,role:"manager"},201);
  const invitationToken=link("invite",email);
  await send(register,{fullName:"Staff",password:user.password,email,invitationToken},202);
  await send(verify,{token:link("verify_email",email)});
  assert.equal((await send(me,{})).companies[0].role,"manager");
  await send(requestReset,{email:user.email},202);
  const change={token:link("reset_password"),password:"new-synthetic-passphrase"};
  await send(reset,change);
  await send(reset,change,400);
  await send(login,{email:user.email,password:change.password});
  assert.equal((await send(me,{})).companies[0].role,"owner");
  assert.equal(urls.length,6);
  assert.ok(urls.every(u=>u===endpoint));
  for (const {arguments:[,options]} of mocked.mock.calls){
    assert.equal(options.headers["X-YaCloud-SubjectToken"],mail.POSTBOX_IAM_TOKEN);
    assert.equal(options.headers.authorization,undefined);
    assert.equal(options.redirect,"error");
    assert.ok(options.signal instanceof AbortSignal);
  }
});

test("missing acceptance, transport failures and refusals disable unsent links without provider fallback",async t=>{
  const {send,DB,mocked}=fixture(t);
  const calls=[];
  mocked.mock.mockImplementation(async url=>{calls.push(url);return Response.json({});});
  assert.equal((await send(register,user,202)).verificationEmailSent,false);
  mocked.mock.mockImplementation(async url=>{calls.push(url);throw Error("unavailable");});
  await send(resend,user,202);
  mocked.mock.mockImplementation(async url=>{calls.push(url);return new Response(null,{status:403});});
  await send(resend,user,202);
  assert.deepEqual(calls,[endpoint,endpoint,endpoint]);
  assert.equal(DB.prepare("SELECT COUNT(*) AS n FROM email_verification_tokens WHERE used_at IS NULL").first().n,0);
});

test("attached service account is explicit, shared per runtime and renewed after authorization failure",async t=>{
  const env={...mail,POSTBOX_AUTH:"vm",POSTBOX_IAM_TOKEN:undefined};
  assert.equal(mailConfigured(env),false);
  env.NODE_RUNTIME="1";
  assert.equal(mailConfigured(env),true);
  let tokens=0,deny=false;
  const seen=[];
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    if(url===endpoint){
      seen.push(options.headers["X-YaCloud-SubjectToken"]);
      return deny ? new Response(null,{status:401}) : Response.json({MessageId:"ok"});
    }
    assert.equal(url,"http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token");
    assert.equal(options.headers["Metadata-Flavor"],"Google");
    assert.equal(options.redirect,"error");
    return Response.json({access_token:"fixture-"+(++tokens),expires_in:3600});
  });
  assert.deepEqual(await Promise.all([deliverMail(env,note),deliverMail(env,note)]),[true,true]);
  deny=true;
  assert.equal(await deliverMail(env,note),false);
  deny=false;
  assert.equal(await deliverMail(env,note),true);
  assert.deepEqual(seen,["fixture-1","fixture-1","fixture-1","fixture-2"]);
});

test("unknown provider, missing credentials or untrusted origin cannot route mail",async t=>{
  const mock=t.mock.method(globalThis,"fetch",async()=>Response.json({MessageId:"bad"}));
  for(const patch of [{MAIL_PROVIDER:"unsupported"},{POSTBOX_IAM_TOKEN:""},{APP_ORIGIN:"http://example.test"},{EMAIL_FROM:"invalid"},{POSTBOX_AUTH:"vm",NODE_RUNTIME:"1"}]){
    assert.equal(await deliverMail({...mail,...patch,RESEND_API_KEY:"unused"},note),false);
  }
  assert.equal(await deliverMail(mail,{...note,to:["a@example.test,b@example.test"]}),false);
  assert.equal(mock.mock.callCount(),0);
});
