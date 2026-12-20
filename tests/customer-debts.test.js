import test from "node:test";
import assert from "node:assert/strict";
import { openSqliteD1Database } from "../server/d1-adapter.js";
import { onRequestGet } from "../functions/api/payments.js";
import { sha256 } from "../functions/api/_lib/auth.js";

test("completed balances group by customer within a company and exclude reversed payments",async t=>{
  const DB=openSqliteD1Database();
  t.after(()=>DB.close());
  await DB.exec(`
    CREATE TABLE users(id,email,full_name,email_verified_at);
    CREATE TABLE sessions(user_id,token_hash,expires_at,revoked_at);
    CREATE TABLE company_memberships(company_id,user_id,is_active,role);
    CREATE TABLE customers(id,company_id,name);
    CREATE TABLE orders(id,company_id,customer_id,status,price_amount,created_at DEFAULT 1,address,assigned_to);
    CREATE TABLE order_payments(id,company_id,order_id,amount);
    CREATE TABLE order_payment_reversals(id,company_id,payment_id);
    INSERT INTO users VALUES('u','staff@example.test','Tester',1);
    INSERT INTO company_memberships VALUES('a','u',1,'manager');
    INSERT INTO customers VALUES('x','a','Анна'),('y','a','Анна'),('x','b','Other');
    INSERT INTO orders(id,company_id,customer_id,status,price_amount) VALUES
      ('one','a','x','completed',500),('two','a','x','completed',100),
      ('three','a','y','completed',300),('four','a',NULL,'completed',200),
      ('five','a','x','assigned',900),('six','a','x','cancelled',900),
      ('seven','a','x','completed',50),('one','b','x','completed',900);
    INSERT INTO order_payments VALUES('p','a','one',200),('q','a','one',100),('s','a','seven',50),('t','b','one',500);
    INSERT INTO order_payment_reversals VALUES('r','a','q'),('z','b','p');
  `);
  await DB.prepare("INSERT INTO sessions VALUES('u',?,unixepoch()+600,NULL)").bind(await sha256("fixture")).run();
  const get=(query="customerDebts=1",search="")=>onRequestGet({env:{DB},request:new Request("https://example.test/api/payments?companyId=a&"+query,{headers:{"X-Report-Search":search,cookie:"__Host-ck_session=fixture"}})});
  const data=await (await get()).json();
  assert.equal(data.balanceTotal,900);
  assert.equal(data.orderTotal,4);
  assert.deepEqual(data.groups.map(g=>[g.customerId,g.balance,g.orderCount]),[["x",400,2],["y",300,1],[null,200,1]]);
  const filtered=await (await get("customerDebts=1&minimum=400",encodeURIComponent("аНН"))).json();
  assert.deepEqual(filtered,{groups:[data.groups[0]],groupCount:1,orderTotal:2,balanceTotal:400});
  for(const term of ["*","?","[","Other"]){
    assert.equal((await (await get("customerDebts=1",term)).json()).balanceTotal,0);
  }
  for(const query of ["minimum=-1","minimum=1.5","debtSort=random"])
    assert.equal((await get("customerDebts=1&"+query)).status,400);
  assert.equal((await get("customerDebts=1","%ZZ")).status,400);
  await DB.exec("UPDATE orders SET price_amount=600 WHERE id='three'");
  const sorted=await (await get("customerDebts=1&debtSort=orders")).json();
  assert.deepEqual(sorted.groups.map(g=>g.balance),[400,600,200]);
  await DB.exec("UPDATE orders SET price_amount=300 WHERE id='three'");
  const report=await (await get("reportOnly=1&reportUnlinked=1&onlyDue=1&reportStatus=completed")).json();
  assert.deepEqual(report.orderReport.map(o=>o.orderId),["four"]);
  assert.equal((await get("customerDebts=1&page=-1")).status,400);
  await DB.exec(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<25)
    INSERT INTO customers SELECT 'c'||i,'a','Анна' FROM n;
    INSERT INTO orders(id,company_id,customer_id,status,price_amount)
      SELECT id,'a',id,'completed',10 FROM customers WHERE id LIKE 'c%';
  `);
  const second=await (await get("customerDebts=1&page=1")).json();
  assert.equal(second.groups.length,3);
  assert.equal(second.balanceTotal,1150);
  const matches=await (await get("customerDebts=1&page=1&minimum=10",encodeURIComponent("АННА"))).json();
  assert.equal(matches.groups.length,2);
  assert.equal(matches.balanceTotal,950);
  await DB.exec("UPDATE company_memberships SET role='executor'");
  assert.equal((await get()).status,403);
});
