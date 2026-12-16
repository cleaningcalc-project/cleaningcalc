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
 const revoke={companyId:'a',action:'revoke',linkKey};
 assert.equal((await call(revoke,'u')).status,403);
 assert.equal((await call(revoke)).status,200);
 assert.equal((await read()).status,404);
 assert.notEqual((await (await call(publish)).json()).linkKey,linkKey);
 assert.equal((await call(revoke)).status,409);
 assert.equal((await read()).status,404);
});
