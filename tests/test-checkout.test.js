import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {openSqliteD1Database} from "../server/d1-adapter.js";
import {sha256} from "../functions/api/_lib/auth.js";
import {onRequestPost as checkout} from "../functions/api/subscription/test-checkout.js";
import {onRequestPost as notice} from "../functions/api/subscription/test-notification.js";
import {onRequestGet as plans} from "../functions/api/subscription/plans.js";

async function setup(t){
 const DB=openSqliteD1Database();
 t.after(()=>DB.close());
 const dir=new URL("../migrations/",import.meta.url);
 for(const file of readdirSync(dir).filter(f=>f.endsWith(".sql")).sort())DB.exec(readFileSync(new URL(file,dir),"utf8"));
 DB.exec(`INSERT INTO companies(id,name) VALUES('a','Test'),('b','Other');
 INSERT INTO users(id,email,password_hash,email_verified_at) VALUES('u','a@example.test','-',1);
 INSERT INTO company_memberships(company_id,user_id,role) VALUES('a','u','owner');
 INSERT INTO subscription_plans(id,code,display_name,price_monthly_rub,price_yearly_rub,is_active) VALUES('p','demo','Demo',100,990,1)`);
 DB.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,'u',unixepoch()+500)").bind(await sha256("fixture")).run();
 const origin="https://pilot.example.test";
 const env={DB,PUBLIC_ORIGIN:origin,APP_ORIGIN:origin,NODE_RUNTIME:"1",NODE_ENV:"test",TEST_CHECKOUT_COMPANY:"a",YOOKASSA_TEST_SHOP:"123",YOOKASSA_TEST_SECRET:"test_synthetic_value"};
 const start={companyId:"a",action:"start",id:crypto.randomUUID(),amountRub:100,interval:"monthly",planCode:"demo"};
 const headers={origin,cookie:"__Host-ck_session=fixture","content-type":"application/json"};
 const call=(body=start,handler=checkout,h=headers)=>handler({env,request:new Request(origin+"/api",{method:"POST",headers:h,body:JSON.stringify(body)})});
 const catalog=async()=> (await plans({env,request:new Request(origin+"/api/subscription/plans?companyId=a",{headers})})).json();
 const payment={id:crypto.randomUUID(),test:true,recipient:{account_id:"123"},amount:{value:"100.00",currency:"RUB"},metadata:{checkout_id:start.id},status:"pending",paid:false,confirmation:{confirmation_url:"https://yoomoney.ru/demo"}};
 const merchant={account_id:"123",test:true},creates=[];
 t.mock.method(globalThis,"fetch",async(url,options)=>{
  if(url==="https://api.yookassa.ru/v3/me")return Response.json(merchant);
  if(url==="https://api.yookassa.ru/v3/payments"){
   creates.push([options.headers["Idempotence-Key"],JSON.parse(options.body)]);
   if(merchant.timeout)throw Error();
   return Response.json(payment);
  }
  assert.equal(url,"https://api.yookassa.ru/v3/payments/"+payment.id);
  return Response.json(payment);
 });
 const notification={type:"notification",event:"payment.succeeded",object:{id:payment.id,status:"succeeded",paid:true}};
 const status=()=>call({...start,action:"status"});
 return {DB,env,call,start,catalog,payment,merchant,creates,notification,status};
}

test("test checkout stays off in production and excludes admins, other tenants and live merchants",async t=>{
 const {env,DB,call,start,catalog,merchant,creates}=await setup(t);
 assert.equal((await catalog()).testCheckout,true);
 env.NODE_ENV="production";
 assert.equal((await call()).status,404);
 assert.equal((await catalog()).testCheckout,undefined);
 env.NODE_ENV="test";
 assert.equal((await call({...start,companyId:"b"})).status,404);
 assert.equal((await call(start,checkout,{})).status,403);
 assert.equal((await call(start,checkout,{origin:env.PUBLIC_ORIGIN})).status,401);
 DB.exec("UPDATE company_memberships SET role='administrator'");
 assert.equal((await call()).status,403);
 assert.equal((await catalog()).testCheckout,undefined);
 DB.exec("UPDATE company_memberships SET role='owner'");
 assert.equal((await call({...start,amountRub:1})).status,409);
 merchant.test=false;
 assert.equal((await call()).status,502);
 assert.equal(creates.length,0);
});

test("retries preserve server-priced checkout and only provider reads confirm sandbox payments",async t=>{
 const {DB,call,start,payment,merchant,creates,notification,status}=await setup(t);
 merchant.timeout=true;
 assert.equal((await call()).status,502);
 merchant.timeout=false;
 const pending=(await (await call()).json()).checkout;
 assert.equal(pending.confirmationUrl,"https://yoomoney.ru/demo");
 assert.deepEqual(creates[0],creates[1]);
 assert.equal(creates[0][0],start.id);
 assert.deepEqual(creates[0][1].amount,{value:"100.00",currency:"RUB"});
 assert.equal(new URL(creates[0][1].confirmation.return_url).searchParams.get("testCheckout"),start.id);
 assert.equal((await call({...start,id:crypto.randomUUID()})).status,409);
 assert.equal((await call(notification,notice,{})).status,503);
 assert.equal((await (await status()).json()).checkout.state,"pending");
 payment.paid=true;payment.status="succeeded";
 assert.equal((await call(notification,notice,{})).status,200);
 assert.equal((await call(notification,notice,{})).status,200);
 assert.equal((await (await status()).json()).checkout.state,"succeeded");
 assert.equal((await (await call()).json()).checkout.state,"succeeded");
 assert.equal(creates.length,2);
 for(const table of ["company_subscriptions","subscription_events","order_payments"])
  assert.equal(DB.prepare("SELECT count(*) AS n FROM "+table).first().n,0);
});

test("wrong recipient, reference, amount, redirect and unpaid success never confirm",async t=>{
 const {DB,call,payment,status}=await setup(t);
 const original=structuredClone(payment);
 payment.confirmation.confirmation_url="https://example.test/other";
 assert.equal((await call()).status,502);
 Object.assign(payment,original);
 assert.equal((await call()).status,200);
 for(const patch of [{recipient:{account_id:"456"}},{test:false},{amount:{currency:"RUB",value:"1.00"}},{metadata:{}},{status:"succeeded",paid:false}]){
  Object.assign(payment,original,patch);
  assert.equal((await status()).status,502);
  assert.equal(DB.prepare("SELECT state FROM test_checkouts").first().state,"pending");
 }
 Object.assign(payment,original,{status:"canceled"});
 assert.equal((await (await status()).json()).checkout.state,"canceled");
});
