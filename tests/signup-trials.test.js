import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { openSqliteD1Database } from "../server/d1-adapter.js";
import { onRequestPost as register } from "../functions/api/auth/register.js";
import { onRequestPost as resend } from "../functions/api/auth/resend-verification.js";
import { onRequestPost as verify } from "../functions/api/auth/verify.js";
import { onRequestGet as overview } from "../functions/api/subscription.js";
import { sha256 } from "../functions/api/_lib/auth.js";
import { checkOrderCreationEntitlement as orders, checkSeatCreationEntitlement as seats } from "../functions/api/_lib/entitlements.js";

function fixture(t) {
  const DB = openSqliteD1Database();
  t.after(() => DB.close());
  const dir = new URL("../migrations/",import.meta.url);
  for (const file of readdirSync(dir).filter(path=>path.endsWith(".sql")).sort())
    DB.exec(readFileSync(new URL(file,dir),"utf8"));
  DB.exec("INSERT INTO subscription_plans(id,code,display_name,is_active,max_active_seats,max_orders_per_period) VALUES('p','demo','Demo',1,2,10)");
  const env = { DB, RESEND_API_KEY:"fixture", EMAIL_FROM:"test@example.test", SIGNUP_TRIAL_PLAN:"demo", SIGNUP_TRIAL_DAYS:"7" };
  const tokens=[];
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(url,"https://api.resend.com/emails");
    tokens.push(JSON.parse(options.body).html.match(/verify_email=([^"]+)/)[1]);
    return Response.json({id:"mock"});
  });
  const origin="https://example.test";
  const post=(handler,data)=>handler({env,request:new Request(origin+"/api/auth/test",{
    method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(data)
  })});
  const owner={email:"user@example.test",fullName:"Tester",companyName:"Demo",password:"testing-long-pass",planCode:"other",trialDays:365};
  const first=sql=>DB.prepare(sql).first();
  return {env,DB,post,owner,tokens,first};
}

test("owner trial starts once on verification, survives resend and expires without changing saved data",async t=>{
  const {env,DB,post,owner,tokens,first}=fixture(t);
  const signup=await post(register,owner);
  assert.equal(signup.status,202);
  assert.match((await signup.json()).message,/7 дн/);
  assert.equal(await first("SELECT id FROM company_subscriptions"),null);
  const pending=await first("SELECT * FROM pending_signup_trials");
  assert.equal(pending.days,7);
  env.SIGNUP_TRIAL_DAYS="2";
  await post(resend,{email:owner.email});
  assert.equal(tokens.length,2);
  assert.equal((await post(verify,{token:tokens[0]})).status,400);
  assert.equal(await first("SELECT id FROM company_subscriptions"),null);
  const response=await post(verify,{token:tokens[1]});
  assert.equal(response.status,200);
  const cookie=response.headers.get("set-cookie").split(";")[0];
  const company=pending.company_id;
  const data=await (await overview({env,request:new Request("https://example.test/api/subscription?companyId="+company,{headers:{cookie}})})).json();
  assert.equal(data.legacy,false);
  assert.equal(data.subscription.planCode,"demo");
  assert.equal(data.subscription.status,"trialing");
  const end=data.subscription.trialEndsAt;
  assert.equal(end,(await first("SELECT email_verified_at FROM users")).email_verified_at+7*86400);
  assert.equal(await first("SELECT * FROM pending_signup_trials"),null);
  assert.equal((await post(verify,{token:tokens[1]})).status,400);
  for (const check of [orders,seats]) {
    assert.equal((await check(DB,company,end-1)).allowed,true);
    assert.equal((await check(DB,company,end)).reason,"subscription_expired");
  }
  assert.equal((await first("SELECT count(*) AS n FROM company_subscriptions")).n,1);
  assert.equal((await first("SELECT count(*) AS n FROM subscription_events")).n,0);
});

test("incomplete or unavailable signup plans cannot create an unrestricted company",async t=>{
  const {env,DB,post,owner,tokens,first}=fixture(t);
  for (const value of [undefined,"0","366","1.5"]) {
    env.SIGNUP_TRIAL_DAYS=value;
    assert.equal((await post(register,owner)).status,503);
  }
  env.SIGNUP_TRIAL_DAYS="7";
  DB.exec("UPDATE subscription_plans SET is_active=0");
  assert.equal((await post(register,owner)).status,503);
  assert.equal(await first("SELECT id FROM users"),null);
  assert.equal(tokens.length,0);
});

test("existing companies and invited staff never receive an owner trial",async t=>{
  const {env,DB,post,owner,tokens,first}=fixture(t);
  delete env.SIGNUP_TRIAL_PLAN;
  delete env.SIGNUP_TRIAL_DAYS;
  assert.equal((await post(register,owner)).status,202);
  assert.equal((await post(verify,{token:tokens[0]})).status,200);
  env.SIGNUP_TRIAL_PLAN="demo";
  env.SIGNUP_TRIAL_DAYS="7";
  const invitationToken="test-invitation-1234567890";
  await DB.prepare(`INSERT INTO invitations(id,company_id,email,role,token_hash,invited_by,expires_at)
    SELECT 'i',company_id,'team@example.test','manager',?,user_id,unixepoch()+600 FROM company_memberships`)
    .bind(await sha256(invitationToken)).run();
  assert.equal((await post(register,{...owner,email:"team@example.test",invitationToken})).status,202);
  assert.equal((await post(verify,{token:tokens[1]})).status,200);
  assert.equal((await first("SELECT count(*) AS n FROM company_memberships WHERE is_active=1")).n,2);
  assert.equal(await first("SELECT id FROM company_subscriptions"),null);
  assert.equal(await first("SELECT * FROM pending_signup_trials"),null);
});

test("a resend between token lookup and the verification batch preserves the replacement link",async t=>{
  const {DB,post,owner,tokens,first}=fixture(t);
  await post(register,owner);
  const batch=DB.batch.bind(DB);
  DB.batch=async statements=>{
    DB.batch=batch;
    await post(resend,{email:owner.email});
    return batch(statements);
  };
  assert.equal((await post(verify,{token:tokens[0]})).status,400);
  assert.equal(await first("SELECT id FROM company_subscriptions"),null);
  assert.equal((await post(verify,{token:tokens[1]})).status,200);
  assert.equal((await first("SELECT count(*) AS n FROM company_subscriptions")).n,1);
});

test("a plan disabled during registration rolls back the company, owner and trial",async t=>{
  const {DB,post,owner,tokens,first}=fixture(t);
  const batch=DB.batch.bind(DB);
  DB.batch=statements=>{
    DB.exec("UPDATE subscription_plans SET is_active=0");
    return batch(statements);
  };
  assert.equal((await post(register,owner)).status,409);
  for (const table of ["users","companies","company_memberships","pending_signup_trials"])
    assert.equal(await first("SELECT * FROM "+table),null);
  assert.equal(tokens.length,0);
});
