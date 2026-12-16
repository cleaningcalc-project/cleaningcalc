import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {sha256} from '../functions/api/_lib/auth.js';
import {onRequestGet,onRequestPatch} from '../functions/api/orders.js';

test('Shared reminders respect company, role, revision and visit timing',async t=>{
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec(`
 CREATE TABLE orders(id,company_id,status,scheduled_at INTEGER,duration_minutes INTEGER,customer_id,calculation_id,assigned_to,address,notes,price_amount,created_at,updated_at);
 CREATE TABLE users(id,email,full_name,email_verified_at);
 CREATE TABLE sessions(user_id,token_hash,expires_at,revoked_at);
 CREATE TABLE company_memberships(company_id,user_id,role,is_active);
 CREATE TABLE auth_rate_limits(bucket_key PRIMARY KEY,attempts,window_started_at);
 CREATE TABLE customers(company_id,id,name,phone);
 CREATE TABLE order_payments(company_id,order_id,id,amount);
 CREATE TABLE order_payment_reversals(company_id,payment_id,id);
 INSERT INTO users VALUES ('u','','',1),('v','','',1);
 INSERT INTO company_memberships VALUES ('a','u','manager',1),('a','v','owner',1);
 INSERT INTO orders(id,company_id,status,scheduled_at,assigned_to)
 VALUES ('x','a','assigned',4000000000,'u'),('y','b','new',4000000000,NULL);`);
 for(const id of ['u','v'])db.prepare('INSERT INTO sessions VALUES (?,?,4000000000,NULL)').run(id,await sha256(id));
 const env={DB:{prepare(sql){
  const stmt=db.prepare(sql);
  function bind(...args){return {first:()=>stmt.get(...args),run:()=>stmt.run(...args),all:()=>({results:stmt.all(...args)})};}
  return {bind,...bind()};
 }}};
 const origin='https://example.test';
 function call(patch,user='u'){
  const request=new Request(origin+'/api/orders?companyId=a&reminders=1',{
   headers:{origin,cookie:'__Host-ck_session='+user},method:patch?'PATCH':'GET',
   body:patch?JSON.stringify({action:'visitReminder',companyId:'a',orderId:'x',sent:true,revision:0,scheduledAt:4000000000,durationMinutes:null,...patch}):undefined
  });
  return (patch?onRequestPatch:onRequestGet)({request,env});
 }
 const lookup=async (id,user='u')=>onRequestGet({env,request:new Request(origin+'/api/orders?companyId=a&reminders=1&reminderOrderId='+id,{headers:{cookie:'__Host-ck_session='+user}})});
 const read=async user=>(await (await call(null,user)).json()).orders[0];
 assert.equal((await read()).reminderRevision,undefined);
 db.exec(readFileSync(new URL('../migrations/20261216_visit_reminders.sql',import.meta.url),'utf8'));
 assert.equal((await call({orderId:'y'})).status,409);
 assert.equal((await call({sent:'true'})).status,400);
 assert.equal((await call({})).status,200);
 assert.ok((await read('v')).reminderSentAt);
 assert.ok((await (await lookup('x','v')).json()).orders[0].reminderSentAt);
 assert.deepEqual((await (await lookup('y')).json()).orders,[]);
 assert.equal((await lookup('')).status,400);
 assert.equal((await call({sent:false},'v')).status,409);
 assert.equal((await call({sent:false,revision:1},'v')).status,200);
 assert.equal((await read()).reminderSentAt,null);
 assert.equal((await call({revision:2})).status,200);
 db.exec("UPDATE orders SET duration_minutes=45 WHERE id='x'");
 assert.equal((await read()).reminderSentAt,null);
 assert.equal((await call({revision:4,durationMinutes:45})).status,200);
 db.exec("UPDATE orders SET scheduled_at=scheduled_at+60 WHERE id='x'");
 assert.equal((await read()).reminderSentAt,null);
 db.exec("UPDATE company_memberships SET role='executor' WHERE user_id='u'");
 assert.equal((await read()).reminderRevision,undefined);
 assert.equal((await lookup('x')).status,403);
 assert.equal((await call({})).status,403);
});
