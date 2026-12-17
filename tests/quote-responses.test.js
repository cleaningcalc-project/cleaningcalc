import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {sha256} from '../functions/api/_lib/auth.js';
import {onRequestPost as reply} from '../functions/api/quotes/public.js';
import {onRequestGet as list} from '../functions/api/quotes/index.js';

test('Quote feedback is scoped, immutable, idempotent and only accepted for live links',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(`CREATE TABLE public_quote_links(id TEXT PRIMARY KEY,company_id,calculation_id,created_at,token_hash,expires_at,revoked_at);
 CREATE TABLE auth_rate_limits(bucket_key PRIMARY KEY,attempts,window_started_at);
 CREATE TABLE calculations(id,company_id,total_amount,client_name_snapshot,client_phone_snapshot,client_city_snapshot,customer_id,cleaning_type,area,rooms,bathrooms,windows_count,details_json,created_at);
 CREATE TABLE users(id,email,full_name,email_verified_at);
 CREATE TABLE sessions(user_id,token_hash,expires_at,revoked_at);
 CREATE TABLE company_memberships(company_id,user_id,role,is_active);
 INSERT INTO users VALUES('u','','',1);
 INSERT INTO company_memberships VALUES('a','u','manager',1);
 INSERT INTO calculations VALUES('c','a',1000,'Test','','','client','regular',50,2,1,2,'{"extras":[{"key":"windows"}]}',100);`);
 db.exec(readFileSync(new URL('../migrations/20261220_quote_responses.sql',import.meta.url),'utf8'));
 db.prepare('INSERT INTO sessions VALUES(?,?,4000000000,NULL)').run('u',await sha256('session'));
 const env={DB:{prepare(sql){
  const stmt=db.prepare(sql);
  function bind(...args){return {first:()=>stmt.get(...args),run:()=>stmt.run(...args),all:()=>({results:stmt.all(...args)})};}
  return {bind,...bind()};
 }}};
 const origin='https://example.test',token='a'.repeat(43);
 for(const [key,expiry,revoked] of [['a',4000000000,null],['b',1,null],['c',4000000000,1]]){
  db.prepare("INSERT INTO public_quote_links VALUES(?,'a','c',1,?,?,?)").run(key,await sha256(key.repeat(43)),expiry,revoked);
 }
 const post=(decision,link=token,site=origin)=>reply({env,request:new Request(origin+'/api/quotes/public',{
  method:'POST',headers:{origin:site},body:JSON.stringify({token:link,decision})})});
 const get=company=>list({env,request:new Request(origin+'/api/quotes?companyId='+company,{headers:{cookie:'__Host-ck_session=session'}})});
 assert.equal((await post('bad')).status,400);
 assert.equal((await post('changes',token,'https://other.test')).status,403);
 for(const key of ['b','c','d'])assert.equal((await post('changes',key.repeat(43))).status,404);
 for(let i=0;i<2;i++)assert.equal((await post('changes')).status,200);
 assert.equal((await post('interested')).status,409);
 const links=(await (await get('a')).json()).links;
 assert.equal(links.filter(l=>l.decision).length,1);
 assert.equal(links.find(l=>l.id==='a').decision,'changes');
 assert.equal((await get('b')).status,403);
 const prepare=id=>get("a&responseFor="+id);
 const revision=(await (await prepare("a")).json()).estimate;
 assert.equal(revision.customerId,"client");
 assert.deepEqual(revision.extraKeys,["windows"]);
 assert.equal((await prepare("b")).status,404);
 assert.equal((await prepare("c")).status,404);
 assert.equal((await prepare("missing")).status,404);
 assert.equal((await prepare("")).status,400);
 db.exec("INSERT INTO public_quote_links VALUES('d','a','c',1,'hash',4000000000,NULL)");
 assert.equal((await prepare("d")).status,404);
 db.exec("INSERT INTO quote_responses(link_id,decision) VALUES('d','interested')");
 const order=(await (await prepare("d")).json()).estimate;
 assert.equal(order.decision,"interested");
 assert.equal(order.total,1000);
 assert.equal(order.id,"c");
 db.exec("UPDATE public_quote_links SET company_id='b' WHERE id='d'");
 assert.equal((await prepare("d")).status,404);
 db.exec("UPDATE public_quote_links SET expires_at=1 WHERE id='a'");
 assert.equal((await prepare("a")).status,404);
 db.exec("UPDATE public_quote_links SET expires_at=4000000000,revoked_at=1 WHERE id='a'");
 assert.equal((await prepare("a")).status,404);
 db.exec("UPDATE company_memberships SET role='executor'");
 assert.equal((await prepare("a")).status,403);
 assert.equal((await get('a')).status,403);
 db.exec("UPDATE public_quote_links SET revoked_at=1");
 assert.equal((await post('changes')).status,404);
});
