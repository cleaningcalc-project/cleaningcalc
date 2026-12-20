import test from "node:test";
import assert from "node:assert/strict";
import { openSqliteD1Database } from "../server/d1-adapter.js";
import { onRequestGet } from "../functions/api/orders.js";
import { sha256 } from "../functions/api/_lib/auth.js";

test("Order pages preserve schedule bounds, role restrictions and ties", async t => {
  const DB = openSqliteD1Database();
  t.after(() => DB.close());
  await DB.exec(`
    CREATE TABLE users(id,email,full_name,email_verified_at);
    CREATE TABLE sessions(user_id,token_hash,expires_at,revoked_at);
    CREATE TABLE auth_rate_limits(bucket_key PRIMARY KEY, attempts, window_started_at);
    CREATE TABLE company_memberships(company_id,user_id,is_active,role);
    CREATE TABLE company_subscriptions(company_id,plan_id,status,trial_started_at,trial_ends_at,current_period_started_at,current_period_ends_at,cancel_at_period_end);
    CREATE TABLE subscription_plans(id,is_active,max_orders_per_period);
    CREATE TABLE customers(id,company_id,name,phone);
    CREATE TABLE calculations(id,company_id,customer_id,total_amount);
    CREATE TABLE order_payments(company_id,order_id,amount,id);
    CREATE TABLE order_payment_reversals(company_id,payment_id,id);
    CREATE TABLE orders(duration_minutes INTEGER,assigned_to,updated_at,id,company_id,customer_id,calculation_id,created_by,status,scheduled_at,address,notes,price_amount,idempotency_key,created_at DEFAULT (unixepoch()));
    CREATE UNIQUE INDEX unique_request ON orders(company_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE TABLE order_events(id,company_id,order_id,actor_id,event_type,old_value,new_value);
    INSERT INTO users VALUES('u','staff@example.test','Tester',1);
    INSERT INTO company_memberships VALUES('a','u',1,'manager');
    INSERT INTO customers VALUES('client','a',null,null);
    INSERT INTO calculations VALUES('saved','a','client',8000);
  `);
  await DB.prepare("INSERT INTO sessions VALUES('u',?,unixepoch()+600,NULL)").bind(await sha256("fixture")).run();
  for(let i=0;i<156;i++){
    await DB.prepare("INSERT INTO orders(id,company_id,assigned_to,scheduled_at,created_at,status,price_amount) VALUES(?,?,?,?,?,'new',500)")
      .bind("id-"+i,i===155?"b":"a",i%2?"u":"other",i<125?1000+i%2:null,200+i%3).run();
  }
  async function get(query){
    return onRequestGet({env:{DB},request:new Request("https://example.test/api/orders?companyId=a&paged=1"+query,
      {headers:{cookie:"__Host-ck_session=fixture"}})});
  }
  async function collect(query){
    const rows=[];
    let cursor="";
    for(let i=0;i<6;i++){
      const response=await get(query+cursor);
      assert.equal(response.status,200);
      const data=await response.json();
      rows.push(...data.orders);
      if(!data.nextCursor)return rows;
      cursor="&cursor="+encodeURIComponent(data.nextCursor);
    }
    assert.fail("pagination did not finish");
  }
  const all=await collect("");
  assert.equal(all.length,155);
  assert.equal(new Set(all.map(o=>o.id)).size,155);
  assert.equal(all[125].scheduledAt,null);
  assert.equal(all.some(o=>o.id==="id-155"),false);
  assert.equal((await collect("&scheduledFrom=1000&scheduledTo=1002&limit=100")).length,125);
  assert.equal((await get("&cursor=broken")).status,400);
  await DB.exec("UPDATE company_memberships SET role='executor'");
  const assigned=await collect("");
  assert.equal(assigned.length,77);
  assert.ok(assigned.every(o=>o.assignedTo==="u"&&o.priceAmount===null));
});
