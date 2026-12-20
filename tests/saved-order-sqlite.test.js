import test from "node:test";
import assert from "node:assert/strict";
import { openSqliteD1Database } from "../server/d1-adapter.js";
import { onRequestGet, onRequestPost } from "../functions/api/orders.js";
import { sha256 } from "../functions/api/_lib/auth.js";

test("saved estimates create one order and one event per intended visit in SQLite", async t => {
  const DB = openSqliteD1Database();
  t.after(() => DB.close());
  await DB.exec(`
    CREATE TABLE users(id,email,full_name,email_verified_at);
    CREATE TABLE sessions(user_id,token_hash,expires_at,revoked_at);
    CREATE TABLE auth_rate_limits(bucket_key PRIMARY KEY, attempts, window_started_at);
    CREATE TABLE company_memberships(company_id,user_id,is_active,role);
    CREATE TABLE company_subscriptions(company_id,plan_id,status,trial_started_at,trial_ends_at,current_period_started_at,current_period_ends_at,cancel_at_period_end);
    CREATE TABLE subscription_plans(id,is_active,max_orders_per_period);
    CREATE TABLE customers(id,company_id);
    CREATE TABLE calculations(id,company_id,customer_id,total_amount);
    CREATE TABLE orders(id,company_id,customer_id,calculation_id,created_by,status,assigned_to,scheduled_at,duration_minutes,address,notes,price_amount,idempotency_key,created_at DEFAULT (unixepoch()));
    CREATE UNIQUE INDEX unique_request ON orders(company_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE TABLE order_events(id,company_id,order_id,actor_id,event_type,old_value,new_value);
    INSERT INTO users VALUES('u','staff@example.test','Tester',1);
    INSERT INTO company_memberships VALUES('a','u',1,'manager');
    INSERT INTO customers VALUES('client','a');
    INSERT INTO calculations VALUES('saved','a','client',8000);
  `);
  await DB.prepare("INSERT INTO sessions VALUES('u',?,unixepoch()+600,NULL)").bind(await sha256("fixture")).run();
  const post = (key,checkActiveOrder=true,fields={}) => onRequestPost({env:{DB},request:new Request("https://example.test/api/orders",{
    method:"POST", headers:{origin:"https://example.test",cookie:"__Host-ck_session=fixture","content-type":"application/json"},
    body:JSON.stringify({companyId:"a",calculationId:"saved",idempotencyKey:"request-identifier-"+key,checkActiveOrder,...fields})
  })});
  assert.equal((await post(1)).status,201);
  assert.equal((await post(1)).status,200);
  const conflict=await post(2);
  assert.equal(conflict.status,409);
  assert.equal((await conflict.json()).error,"active_order_exists");
  assert.equal((await DB.prepare("SELECT count(*) AS n FROM order_events").first()).n,1);
  assert.equal((await DB.prepare("SELECT sum(price_amount) AS price FROM orders").first()).price,8000);
  assert.equal((await post(2,false)).status,201);
  await DB.exec("UPDATE orders SET status='completed'");
  assert.equal((await post(3)).status,201);
  assert.equal((await DB.prepare("SELECT count(*) AS n FROM order_events").first()).n,3);
  await DB.exec("INSERT INTO company_memberships VALUES('a','worker',1,'executor')");
  const visit={seriesVisit:true,expectedAmount:8000,seriesWorker:"worker",seriesTravel:30,scheduledAt:1900000000,durationMinutes:60};
  const created=await post(4,false,visit);
  assert.equal(created.status,201);
  const rec=await created.json();
  assert.equal(rec.order.assignedTo,"worker");
  assert.equal(rec.order.status,"assigned");
  assert.equal((await post(4,false,visit)).status,200);
  assert.equal((await post(4,false,{...visit,seriesWorker:"different"})).status,409);
  assert.equal((await post(5,false,{...visit,scheduledAt:1900004200})).status,409);
  assert.equal((await DB.prepare("SELECT count(*) AS n FROM orders").first()).n,4);
  const events=await DB.prepare("SELECT event_type,new_value FROM order_events WHERE order_id=? ORDER BY rowid").bind(rec.order.id).all();
  assert.deepEqual(events.results.map(e=>[e.event_type,e.new_value]),[["created","assigned"],["assigned","worker"]]);

  await DB.exec(`
    ALTER TABLE calculations ADD COLUMN cleaning_type;
    ALTER TABLE calculations ADD COLUMN area;
    UPDATE calculations SET cleaning_type='regular',area=55;
    ALTER TABLE orders ADD COLUMN updated_at;
    ALTER TABLE customers ADD COLUMN name;
    ALTER TABLE customers ADD COLUMN phone;
    CREATE TABLE order_payments(id,company_id,order_id,amount);
    CREATE TABLE order_payment_reversals(id,company_id,payment_id);
  `);
  const seriesId="a".repeat(32);
  const fields={...visit,scheduledAt:1900100000,idempotencyKey:"s1:"+seriesId+":"+crypto.randomUUID()};
  assert.equal((await post(6,false,fields)).status,201);
  assert.equal((await post(6,false,fields)).status,200);
  assert.equal((await post(7,false,{...fields,idempotencyKey:"s1:*"})).status,400);
  const next={...fields,idempotencyKey:"s1:"+seriesId+":"+crypto.randomUUID(),scheduledAt:1900200000};
  assert.equal((await post(8,false,next)).status,201);
  await DB.prepare("INSERT INTO orders(id,company_id,idempotency_key) VALUES('private','other',?)").bind(fields.idempotencyKey).run();
  const get=async query=>{
    const response=await onRequestGet({env:{DB},request:new Request("https://example.test/api/orders?companyId=a&"+query,{headers:{cookie:"__Host-ck_session=fixture"}})});
    assert.equal(response.status,200);
    return (await response.json()).orders;
  };
  const rows=await get("seriesId="+seriesId);
  assert.deepEqual(rows.map(o=>o.scheduledAt),[fields.scheduledAt,next.scheduledAt]);
  assert.ok(rows.every(o=>o.seriesId===seriesId&&o.balanceAmount===8000&&!('idempotencyKey' in o)));
  assert.equal((await get("recurring=1&scheduledFrom=1900150000&scheduledTo=1900250000")).length,1);
  assert.equal((await get("seriesId="+"b".repeat(32))).length,0);
  assert.equal(rows[1].repeatArea,55);
  const extend={...fields,idempotencyKey:"s1:"+seriesId+":"+crypto.randomUUID(),extendFrom:rows[1].id,scheduledAt:1900400000};
  assert.equal((await post(9,false,{...extend,extendFrom:'private'})).status,409);
  assert.equal((await post(9,false,{...extend,scheduledAt:1900150000})).status,409);
  assert.equal((await post(9,false,{...extend,idempotencyKey:"s1:"+"c".repeat(32)+":"+crypto.randomUUID()})).status,409);
  assert.equal((await post(9,false,extend)).status,201);
  assert.equal((await post(9,false,extend)).status,200);
  assert.equal((await get("seriesId="+seriesId)).length,3);
  const more={...extend,idempotencyKey:"s1:"+seriesId+":"+crypto.randomUUID()};
  assert.equal((await post(10,false,{...more,scheduledAt:1900300000})).status,409);
  await DB.exec("INSERT INTO customers(id,company_id) VALUES('second','a'); INSERT INTO calculations(id,company_id,customer_id,total_amount) VALUES('other','a','second',8000)");
  assert.equal((await post(11,false,{...more,extendFrom:null,calculationId:"other",scheduledAt:1900500000})).status,409);
  await DB.prepare("UPDATE orders SET status='cancelled' WHERE id=?").bind(rows[1].id).run();
  assert.equal((await post(12,false,{...more,scheduledAt:1900500000})).status,409);
  await DB.exec("UPDATE company_memberships SET role='executor' WHERE user_id='u'");
  for(const query of ["seriesId="+seriesId,"recurring=1"]){
    const res=await onRequestGet({env:{DB},request:new Request("https://example.test/api/orders?companyId=a&"+query,{headers:{cookie:"__Host-ck_session=fixture"}})});
    assert.equal(res.status,403);
  }
});
