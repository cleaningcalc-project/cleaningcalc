import {onRequestPost as calculateRepeat} from '../functions/api/calculations.js';
import {onRequestGet as findCustomers} from '../functions/api/customers.js';
import * as mail from '../functions/api/lead-mail.js';
import * as leads from '../functions/api/leads.js';
import {onRequestGet as readOrders,onRequestPost as createOrder} from '../functions/api/orders.js';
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

 CREATE TABLE order_payments(id,company_id,order_id,amount);
 CREATE TABLE order_payment_reversals(id,company_id,payment_id);
 CREATE TABLE orders(assigned_to,updated_at,id,company_id,customer_id,calculation_id,created_by,status,scheduled_at,address,notes,price_amount,idempotency_key,duration_minutes,created_at DEFAULT (unixepoch()));
 CREATE UNIQUE INDEX order_keys ON orders(company_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
 CREATE TABLE customers(id,company_id,name,phone,created_by,address,notes,city,created_at DEFAULT (unixepoch()));
 CREATE TABLE calculations(id,company_id,created_at DEFAULT (unixepoch()),created_by,customer_id,cleaning_type,area,rooms,bathrooms,windows_count,base_amount,extras_amount,adjustment_amount,total_amount,details_json,client_name_snapshot,client_phone_snapshot,client_city_snapshot);
 CREATE TABLE company_subscriptions(company_id,plan_id,status,trial_started_at,trial_ends_at,current_period_started_at,current_period_ends_at,cancel_at_period_end);
 CREATE TABLE subscription_plans(id,is_active,max_orders_per_period);
 CREATE TABLE order_events(id,company_id,order_id,actor_id,event_type,old_value,new_value);
 CREATE TABLE companies(id TEXT PRIMARY KEY,name,city,phone);
 CREATE TABLE company_settings(company_id,rates_json,extras_json);
 INSERT INTO companies VALUES('a','Demo','City','123456789');
 INSERT INTO company_settings VALUES('a','{"regular":90,"general":160,"after":220,"private":42}','{"windows":350,"fridge":700,"oven":800,"balcony":900,"ironing":600,"supplies":400}');
 CREATE TABLE users(id TEXT PRIMARY KEY,email,full_name,email_verified_at);
 CREATE TABLE sessions(user_id,token_hash,expires_at,revoked_at);
 CREATE TABLE company_memberships(company_id,user_id,role,is_active);
 CREATE TABLE auth_rate_limits(bucket_key PRIMARY KEY,attempts,window_started_at);
 INSERT INTO users VALUES ('u','','',1),('v','','',1);
 INSERT INTO company_memberships VALUES ('a','u','manager',1),('a','v','owner',1);
`);
 for(const id of ['u','v'])db.prepare('INSERT INTO sessions VALUES (?,?,4000000000,NULL)').run(id,await sha256(id));
 const env={DB:{batch(statements){
  db.exec('BEGIN');
  try{
   const results=statements.map(stmt=>stmt.all());
   db.exec('COMMIT');
   return results;
  }catch(e){db.exec('ROLLBACK');throw e;}
 },prepare(sql){
  const stmt=db.prepare(sql);
  function bind(...args){return {first:()=>stmt.get(...args),run:()=>stmt.run(...args),all:()=>({results:stmt.all(...args),meta:{changes:db.prepare("SELECT changes() n").get().n}})};}
  return {bind,...bind()};
 }}};
 const origin='https://example.test';
 const customers=(query,params="")=>findCustomers({env,request:new Request(origin+"/api/customers?companyId=a&paged=1"+params,
  {headers:{cookie:"__Host-ck_session=u","X-Customer-Search":encodeURIComponent(query)}})});
 db.exec("SAVEPOINT directory");
 const insert=db.prepare("INSERT INTO customers(id,company_id,name,phone,city,created_at) VALUES(?,?,?,?,?,1000)");
 for(let i=0;i<55;i++)insert.run("user-"+i,"a","Алёна "+i,"+7 (900) 123-45-67","Орёл");
 insert.run("outside","b","Алёна","+79001234567","Орёл");
 db.exec("INSERT INTO calculations(id,company_id,customer_id,created_at) VALUES('calc','a','user-1',2000)");
 for(const query of ["алена","АЛЁНА","орел","8 900 1234567","123-45","9001234567"]){
  const first=await (await customers(query)).json();
  assert.equal(first.customers.length,50);
  assert.equal(first.customers[0].id,"user-1");
  const second=await (await customers(query,"&cursor="+encodeURIComponent(first.nextCursor))).json();
  assert.equal(second.customers.length,5);
  assert.equal(second.nextCursor,null);
  assert.equal(new Set([...first.customers,...second.customers].map(row=>row.id)).size,55);
 }
 assert.equal((await customers("","&cursor=oops")).status,400);
 assert.deepEqual((await (await customers("*")).json()).customers,[]);
 db.exec("ROLLBACK TO directory; RELEASE directory");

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
 function inbox(params="",body,phone="",name=""){
  const request=new Request(origin+"/api/leads?companyId=a"+params,{method:body?"PATCH":"GET",
   headers:{origin,cookie:"__Host-ck_session=u","X-Lead-Phone":phone,"X-Lead-Name":name},body:body?JSON.stringify(body):undefined});
  return (body?leads.onRequestPatch:leads.onRequestGet)({request,env});
 }
 assert.equal((await submit()).status,404);
 env.CALCULATOR_LEADS="preview";
 assert.equal((await submit()).status,404);
 env.CALCULATOR_LEADS="enabled";
 db.exec(readFileSync(new URL('../migrations/20261219_lead_mail.sql',import.meta.url),'utf8'));
 db.exec("UPDATE users SET email='owner@example.test' WHERE id='v'");
 function preference(enabled,actor='v',company='a'){
  const request=new Request(origin+'/api/lead-mail?companyId='+company,{
   method:enabled==null?'GET':'PUT',headers:{origin,cookie:'__Host-ck_session='+actor},
   body:enabled==null?undefined:JSON.stringify({enabled,email:"ignored@example.test"})
  });
  return (enabled==null?mail.onRequestGet:mail.onRequestPut)({request,env});
 }
 assert.deepEqual(await (await preference()).json(),{ready:false,enabled:false});
 assert.equal((await preference(true)).status,503);
 const sent=[];
 t.mock.method(globalThis,"fetch",async(url,options)=>{
  sent.push({url,body:JSON.parse(options.body)});
  return new Response("{}",{status:200});
 });
 Object.assign(env,{LEAD_EMAILS:"enabled",RESEND_API_KEY:"fake",EMAIL_FROM:"test@example.test",APP_ORIGIN:origin});
 assert.equal((await preference(true,"u")).status,403);
 assert.equal((await preference(true,"v","b")).status,403);
 assert.equal((await preference(true)).status,200);
 assert.equal((await submit({...payload,amount:1})).status,409);
 assert.equal((await submit({...payload,consent:false})).status,400);
 assert.equal((await submit({...payload,phone:"abc"})).status,400);
 assert.equal((await submit()).status,200);
 assert.equal((await submit()).status,200);
 assert.equal((await submit({...payload,name:"Другой"})).status,409);
 assert.equal(sent.length,1);
 assert.deepEqual(sent[0].body.to,["owner@example.test"]);
 assert.ok(sent[0].body.text.includes(origin+"/?page=customers&companyId=a"));
 assert.doesNotMatch(sent[0].body.text,/Тест|70000000000/);
 assert.equal((await preference(false)).status,200);
 assert.equal((await submit({...payload,requestId:crypto.randomUUID()})).status,200);
 assert.equal(sent.length,1);
 db.prepare("DELETE FROM calculator_leads WHERE request_id<>?").run(payload.requestId);
 assert.equal((await (await preference()).json()).enabled,false);
 const list=(await (await inbox()).json()).leads;
 assert.equal(list.length,1);
 assert.equal(list[0].amount,7350);
 assert.equal(list[0].phone,"+70000000000");
 const search=async(phone,params="")=>(await inbox(params,null,phone)).json();
 assert.equal((await search("7000")).leads.length,1);
 assert.equal((await search("999")).leads.length,0);
 assert.equal((await search("000","&before="+list[0].id)).leads.length,0);
 for(const bad of ["00","12%","1234567890123456"])assert.equal((await inbox("",null,bad)).status,400);
 const byName=async(name,params="")=>(await inbox(params,null,"",encodeURIComponent(name))).json();
 assert.equal((await byName("тЕС")).leads.length,1);
 for(const literal of ["*","?","[","%","_"])assert.equal((await byName(literal)).leads.length,0);
 for(const bad of ["%zz","%00","x".repeat(61)])assert.equal((await inbox("",null,"",bad)).status,400);
 assert.equal((await inbox("",null,"123","name")).status,400);
 db.exec("SAVEPOINT names");
 const addName=db.prepare("INSERT INTO calculator_leads(company_id,request_id,contact_name,phone,details,amount) VALUES('a',?,?, '79000000000','{}',1)");
 for(let i=0;i<45;i++)addName.run("name"+i,i%2?"Алёна [VIP]":"Иван");
 const first=await byName("АЛЕНА [vip]");
 assert.equal(first.leads.length,20);
 const second=await byName("алёна","&before="+first.next);
 assert.equal(second.leads.length,2);
 assert.equal(new Set([...first.leads,...second.leads].map(row=>row.id)).size,22);
 assert.equal(second.next,null);
 db.exec("ROLLBACK TO names; RELEASE names");
 const update={id:list[0].id,handled:true};
 assert.equal((await inbox("",update)).status,200);
 assert.equal((await inbox("",update)).status,409);
 assert.equal((await (await inbox()).json()).leads.length,0);
 assert.equal((await byName("тест")).leads.length,0);
 assert.equal((await byName("тест","&handled=1")).leads.length,1);
 assert.equal((await search("000","&handled=1")).leads.length,1);
 assert.equal((await (await inbox("&handled=1")).json()).leads.length,1);
 const order=(actor='u')=>createOrder({env,request:new Request(origin+'/api/orders',{
  method:'POST',headers:{origin,cookie:'__Host-ck_session='+actor},
  body:JSON.stringify({companyId:'a',leadId:list[0].id,address:'Demo',durationMinutes:60})
 })});
 assert.equal((await order()).status,409);
 assert.equal((await inbox("",{...update,handled:false})).status,200);
 assert.equal((await (await inbox('&summary=1')).json()).pending,1);
 db.exec("UPDATE company_settings SET rates_json=json_set(rates_json,'$.regular',111)");
 assert.equal((await order()).status,409);
 db.exec("UPDATE company_settings SET rates_json=json_set(rates_json,'$.regular',110)");
 const pair=await Promise.all([order(),order('v')]);
 assert.deepEqual(pair.map(r=>r.status).sort(),[201,409]);
 for(const table of ['customers','calculations','orders','order_events']){
  assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,1);
 }
 assert.equal(db.prepare('SELECT price_amount FROM orders').get().price_amount,7350);
 assert.equal((await (await inbox('&summary=1')).json()).pending,0);
 const linkedId=(await (await inbox('&handled=1')).json()).leads[0].orderId;
 assert.ok(linkedId);
 const lookup=id=>readOrders({env,request:new Request(origin+'/api/orders?companyId=a&orderId='+encodeURIComponent(id),
  {headers:{origin,cookie:'__Host-ck_session=u'}})});
 db.exec("INSERT INTO orders(id,company_id,status) VALUES('another','a','new'),('private','b','new')");
 assert.deepEqual((await (await lookup(linkedId)).json()).orders.map(o=>o.id),[linkedId]);
 assert.deepEqual((await (await lookup('private')).json()).orders,[]);
 assert.equal((await lookup('')).status,400);
 const client=db.prepare("SELECT customer_id FROM orders WHERE id=?").get(linkedId).customer_id;
 const history=(id,params="")=>readOrders({env,request:new Request(origin+"/api/orders?companyId=a&limit=2&paged=1&customerId="+encodeURIComponent(id)+params,
  {headers:{origin,cookie:"__Host-ck_session=u"}})});
 const insertOrder=db.prepare("INSERT INTO orders(id,company_id,status,customer_id,created_at) VALUES(?,?,'completed',?,?)");
 insertOrder.run("old-a","a",client,123);
 insertOrder.run("old-b","a",client,123);
 insertOrder.run("foreign","b",client,9999999999);
 insertOrder.run("other","a","other-client",9999999999);
 const recent=await (await history(client)).json();
 assert.deepEqual(recent.orders.map(o=>o.id),[linkedId,"old-b"]);
 assert.equal(recent.orders[0].repeatTotal,7350);
 assert.equal(recent.orders[0].repeatArea,55);
 assert.equal(recent.orders[0].repeatType,"regular");
 assert.equal(recent.orders[1].repeatTotal,null);
 const older=await (await history(client,"&cursor="+encodeURIComponent(recent.nextCursor))).json();
 assert.deepEqual(older.orders.map(o=>o.id),["old-a"]);
 assert.equal(older.nextCursor,undefined);
 const findOrder=(query,params="")=>readOrders({env,request:new Request(origin+"/api/orders?companyId=a&paged=1&limit=1"+params,
  {headers:{origin,cookie:"__Host-ck_session=u","X-Order-Search":encodeURIComponent(query)}})});
 db.exec("SAVEPOINT directory_search");
 db.prepare("UPDATE customers SET name=?, phone=? WHERE id=?").run("Алёна","+7 (999) 123-45-67",client);
 db.exec("UPDATE users SET full_name='Семён' WHERE id='v'");
 db.exec("UPDATE orders SET assigned_to='v',address='Берёзовая улица' WHERE id IN ('old-a','old-b','foreign')");
 for(const term of ['алена','8 999 1234567','123-45','БЕРЕЗОВАЯ','семен']){
  const first=(await (await findOrder(term,"&status=completed")).json());
  assert.deepEqual(first.orders.map(row=>row.id),["old-a"]);
  const second=await (await findOrder(term,"&status=completed&cursor="+encodeURIComponent(first.nextCursor))).json();
  assert.deepEqual(second.orders.map(row=>row.id),["old-b"]);
  assert.equal(second.nextCursor,undefined);
 }
 db.exec("UPDATE orders SET scheduled_at=100 WHERE id='old-a'; UPDATE orders SET scheduled_at=200 WHERE id='old-b'");
 const period="&scheduledFrom=100&scheduledTo=200&workerId=v&status=completed";
 const matches=await (await findOrder("алена",period)).json();
 assert.deepEqual(matches.orders.map(row=>row.id),["old-a"]);
 assert.equal(matches.nextCursor,undefined);
 assert.deepEqual((await (await findOrder("",period.replace("workerId=v","unassigned=1"))).json()).orders,[]);
 const open=await (await findOrder("алена","&unassigned=1&unscheduled=1")).json();
 assert.deepEqual(open.orders.map(row=>row.id),[linkedId]);
 assert.equal((await findOrder("",period+"&unassigned=1")).status,400);
 assert.equal((await findOrder("",period+"&unscheduled=1")).status,400);
 assert.equal((await findOrder("x".repeat(101))).status,400);
 assert.deepEqual((await (await findOrder("*")).json()).orders,[]);
 db.exec("UPDATE company_memberships SET role='executor' WHERE user_id='u'");
 assert.deepEqual((await (await findOrder("семён")).json()).orders,[]);
 assert.equal((await findOrder("",period)).status,403);
 assert.equal((await findOrder("","&unassigned=1")).status,403);
 db.exec("ROLLBACK TO directory_search; RELEASE directory_search");
 const repeat=(params={})=>calculateRepeat({env,request:new Request(origin+"/api/calculations",{
  method:"POST",headers:{origin,cookie:"__Host-ck_session=u"},body:JSON.stringify({companyId:"a",
   customerId:client,repeatOrderId:linkedId,repeatAction:"preview",area:999,extras:{},...params})})});
 assert.equal((await repeat()).status,404);
 db.prepare("UPDATE orders SET status='completed' WHERE id=?").run(linkedId);
 assert.equal((await repeat({customerId:"other-client"})).status,404);
 assert.equal((await repeat({repeatOrderId:"foreign"})).status,404);
 const preview=(await (await repeat()).json()).preview;
 assert.equal(preview.totalAmount,7350);
 assert.equal(preview.extras[0].quantity,2);
 db.exec("UPDATE company_settings SET rates_json=json_set(rates_json,'$.regular',120)");
 assert.equal((await repeat({repeatAction:"save",expectedTotal:7350})).status,409);
 assert.equal(db.prepare("SELECT count(*) n FROM calculations").get().n,1);
 const saved=await repeat({repeatAction:"save",expectedTotal:7900});
 assert.equal(saved.status,201);
 assert.equal((await saved.json()).calculation.totalAmount,7900);
 assert.equal(db.prepare("SELECT price_amount FROM orders WHERE id=?").get(linkedId).price_amount,7350);
 assert.equal((await history("")).status,400);
 assert.equal((await history(client,"&cursor=invalid")).status,400);
 assert.equal((await inbox("",{...update,handled:false})).status,409);
 db.exec("UPDATE company_memberships SET company_id='b' WHERE user_id='u'");
 assert.equal((await inbox()).status,403);
 assert.equal((await inbox("",update)).status,403);
 db.exec("UPDATE company_memberships SET company_id='a',role='executor' WHERE user_id='u'");
 assert.equal((await inbox()).status,403);
 assert.equal((await lookup(linkedId)).status,403);
 assert.equal((await history(client)).status,403);
 assert.equal((await repeat()).status,403);
 const revoke={companyId:'a',action:'revoke',linkKey};
 assert.equal((await call(revoke,'u')).status,403);
 assert.equal((await call(revoke)).status,200);
 assert.equal((await read()).status,404);
 assert.equal((await submit()).status,404);
 assert.notEqual((await (await call(publish)).json()).linkKey,linkKey);
 assert.equal((await call(revoke)).status,409);
 assert.equal((await read()).status,404);
});
