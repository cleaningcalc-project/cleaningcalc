import test from "node:test";
import assert from "node:assert/strict";
import { openSqliteD1Database } from "../server/d1-adapter.js";
import { onRequestPatch, onRequestPost } from "../functions/api/orders.js";
import { sha256 } from "../functions/api/_lib/auth.js";

async function visitFixture(t) {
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
  return DB;
}

test("Order creation stores duration and replays only the same duration", async t => {
  const DB = await visitFixture(t);
  const post = (key, durationMinutes) => onRequestPost({
    env: { DB },
    request: new Request("https://example.test/api/orders", {
      method: "POST",
      headers: { origin: "https://example.test", cookie: "__Host-ck_session=fixture", "content-type": "application/json" },
      body: JSON.stringify({ companyId: "a", calculationId: "saved", scheduledAt: 1900000000,
        idempotencyKey: key, durationMinutes })
    })
  });
  for (const invalid of [-1, 0, 1441, 1.5, "90", true]) {
    const response = await post("invalid-duration-request", invalid);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "invalid_duration");
  }
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM orders").first()).n, 0);
  for (const duration of [undefined, null, 1, 90, 1440]) {
    const key = "order-initial-duration-" + String(duration);
    const created = await post(key, duration);
    assert.equal(created.status, 201);
    const { order } = await created.json();
    const row = await DB.prepare("SELECT duration_minutes AS minutes FROM orders WHERE id = ?").bind(order.id).first();
    assert.equal(row.minutes, duration ?? null);
    const replay = await post(key, duration ?? null);
    assert.equal(replay.status, 200);
    const result = await replay.json();
    assert.equal(result.replayed, true);
    assert.equal(result.order.id, order.id);
    const conflict = await post(key, duration == null ? 90 : null);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, "idempotency_key_conflict");
  }
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM orders").first()).n, 5);
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM order_events").first()).n, 5);
});

test("Assigning or moving a visit checks the executor minute and rejects stale confirmations", async t => {
  const DB = await visitFixture(t);
  await DB.exec(`
    INSERT INTO company_memberships VALUES('a','worker',1,'executor');
    INSERT INTO orders(id,company_id,status,assigned_to,scheduled_at) VALUES
      ('target','a','new',NULL,1201),('busy','a','assigned','worker',1259),
      ('cancelled','a','cancelled','worker',1260),('done','a','completed','worker',1260),
      ('foreign','b','assigned','worker',1260),('another','a','assigned','different',1260);
  `);
  const patch=body=>onRequestPatch({env:{DB},request:new Request("https://example.test/api/orders",{
    method:"PATCH",headers:{origin:"https://example.test",cookie:"__Host-ck_session=fixture","content-type":"application/json"},
    body:JSON.stringify({companyId:"a",orderId:"target",...body})
  })});
  const assign={expectedSlot:{assignedTo:null,scheduledAt:1201},assignedTo:"worker"};
  const first=await patch(assign);
  assert.equal(first.status,409);
  assert.equal((await first.json()).error,"same_minute_visit");
  assert.equal((await DB.prepare("SELECT count(*) n FROM order_events").first()).n,0);
  assert.equal((await patch({...assign,confirmSameMinute:true})).status,200);
  assert.equal((await patch({expectedSlot:{assignedTo:"worker",scheduledAt:1201},scheduledAt:1260})).status,200);
  const move={expectedSlot:{assignedTo:"worker",scheduledAt:1260},scheduledAt:1200};
  assert.equal((await (await patch(move)).json()).error,"same_minute_visit");
  await DB.exec("UPDATE orders SET scheduled_at=1400 WHERE id='target'");
  assert.equal((await (await patch({...move,confirmSameMinute:true})).json()).error,"order_changed_concurrently");
  assert.equal((await DB.prepare("SELECT scheduled_at t FROM orders WHERE id='target'").first()).t,1400);
  await DB.exec("UPDATE orders SET scheduled_at=3600,duration_minutes=120 WHERE id='busy'");
  const change=(scheduledAt,durationMinutes)=>patch({expectedSlot:{assignedTo:"worker",scheduledAt:1400},scheduledAt,durationMinutes});
  assert.equal((await change(7200,null)).status,409);
  assert.equal((await change(1800,31)).status,409);
  assert.equal((await change(10800,0)).status,400);
  assert.equal((await change(10800,1441)).status,400);
  assert.equal((await change(10800,30)).status,200);
  assert.equal((await DB.prepare("SELECT duration_minutes AS d FROM orders WHERE id='target'").first()).d,30);
  assert.equal((await patch({expectedSlot:{assignedTo:"worker",scheduledAt:10800,durationMinutes:30},scheduledAt:1800,durationMinutes:30})).status,200);
  assert.equal((await patch({expectedSlot:{assignedTo:"worker",scheduledAt:1800,durationMinutes:30},scheduledAt:1800,durationMinutes:31})).status,409);
});
