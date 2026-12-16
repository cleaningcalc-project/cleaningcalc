import * as leads from '../functions/api/leads.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {sha256} from '../functions/api/_lib/auth.js';
import {onRequestGet,onRequestPost} from '../functions/api/calculator.js';

test('Public calculator uses live prices, respects ownership and supports revocation',async t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec(`

 CREATE TABLE companies(id TEXT PRIMARY KEY,name,city,phone);
 CREATE TABLE company_settings(company_id,rates_json,extras_json);
 INSERT INTO companies VALUES('a','Demo','City','123456789');
 INSERT INTO company_settings VALUES('a','{"regular":90,"general":160,"after":220,"private":42}','{"windows":350,"fridge":700,"oven":800,"balcony":900,"ironing":600,"supplies":400}');
 CREATE TABLE users(id,email,full_name,email_verified_at);
 CREATE TABLE sessions(user_id,token_hash,expires_at,revoked_at);
 CREATE TABLE company_memberships(company_id,user_id,role,is_active);
 CREATE TABLE auth_rate_limits(bucket_key PRIMARY KEY,attempts,window_started_at);
 INSERT INTO users VALUES ('u','','',1),('v','','',1);
 INSERT INTO company_memberships VALUES ('a','u','manager',1),('a','v','owner',1);
`);
 for(const id of ['u','v'])db.prepare('INSERT INTO sessions VALUES (?,?,4000000000,NULL)').run(id,await sha256(id));
 const env={DB:{prepare(sql){
  const stmt=db.prepare(sql);
  function bind(...args){return {first:()=>stmt.get(...args),run:()=>stmt.run(...args),all:()=>({results:stmt.all(...args)})};}
  return {bind,...bind()};
 }}};
 const origin='https://example.test';

 db.exec(readFileSync(new URL('../migrations/20261217_company_calculators.sql',import.meta.url),'utf8'));
 function call(body,user='v',key){
  const headers=key?{'X-Calculator-Key':key}:{origin,cookie:'__Host-ck_session='+user};
  const request=new Request(origin+'/api/calculator?companyId=a',{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
  return (body?onRequestPost:onRequestGet)({request,env});
 }
 const publish={companyId:'a',action:'publish'};
 assert.equal((await call(publish,'u')).status,403);
 assert.equal((await call({...publish,companyId:'b'})).status,403);
 assert.equal((await call(null,'u')).status,403);
 const {linkKey}=await (await call(publish)).json();
 assert.equal(linkKey.length,43);
 assert.equal((await call(publish)).status,409);
 assert.equal((await (await call()).json()).linkKey,linkKey);
 const read=()=>call(null,null,linkKey);
 const data=await (await read()).json();
 assert.deepEqual(Object.keys(data).sort(),['city','extras','name','phone','rates']);
 assert.equal(data.rates.private,undefined);
 assert.equal(data.rates.regular,90);
 db.exec("UPDATE company_settings SET rates_json=json_set(rates_json,'$.regular',110)");
 assert.equal((await (await read()).json()).rates.regular,110);
 db.exec(readFileSync(new URL('../migrations/20261218_leads.sql',import.meta.url),'utf8'));
 const payload={requestId:crypto.randomUUID(),name:"Тест",phone:"+7 000 000-00-00",consent:true,
  area:55,type:"regular",rooms:3,baths:2,extraKeys:["windows"],windowsCount:2,amount:7350,companyId:"b"};
 async function submit(data=payload){
  const request=new Request(origin+"/api/leads",{method:"POST",headers:{origin,"X-Calculator-Key":linkKey},body:JSON.stringify(data)});
  return leads.onRequestPost({request,env});
 }
 function inbox(params="",body){
  const request=new Request(origin+"/api/leads?companyId=a"+params,{method:body?"PATCH":"GET",
   headers:{origin,cookie:"__Host-ck_session=u"},body:body?JSON.stringify(body):undefined});
  return (body?leads.onRequestPatch:leads.onRequestGet)({request,env});
 }
 assert.equal((await submit()).status,404);
 env.CALCULATOR_LEADS="preview";
 assert.equal((await submit()).status,404);
 env.CALCULATOR_LEADS="enabled";
 assert.equal((await submit({...payload,amount:1})).status,409);
 assert.equal((await submit({...payload,consent:false})).status,400);
 assert.equal((await submit({...payload,phone:"abc"})).status,400);
 assert.equal((await submit()).status,200);
 assert.equal((await submit()).status,200);
 assert.equal((await submit({...payload,name:"Другой"})).status,409);
 const list=(await (await inbox()).json()).leads;
 assert.equal(list.length,1);
 assert.equal(list[0].amount,7350);
 assert.equal(list[0].phone,"+70000000000");
 const update={id:list[0].id,handled:true};
 assert.equal((await inbox("",update)).status,200);
 assert.equal((await inbox("",update)).status,409);
 assert.equal((await (await inbox()).json()).leads.length,0);
 assert.equal((await (await inbox("&handled=1")).json()).leads.length,1);
 db.exec("UPDATE company_memberships SET company_id='b' WHERE user_id='u'");
 assert.equal((await inbox()).status,403);
 assert.equal((await inbox("",update)).status,403);
 db.exec("UPDATE company_memberships SET company_id='a',role='executor' WHERE user_id='u'");
 assert.equal((await inbox()).status,403);
 const revoke={companyId:'a',action:'revoke',linkKey};
 assert.equal((await call(revoke,'u')).status,403);
 assert.equal((await call(revoke)).status,200);
 assert.equal((await read()).status,404);
 assert.equal((await submit()).status,404);
 assert.notEqual((await (await call(publish)).json()).linkKey,linkKey);
 assert.equal((await call(revoke)).status,409);
 assert.equal((await read()).status,404);
});
