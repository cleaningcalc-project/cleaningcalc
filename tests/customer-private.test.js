import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteD1Database } from "../server/d1-adapter.js";
import { createSession, sha256 } from "../functions/api/_lib/auth.js";
import { onRequestGet, onRequestPost, onRequestPut } from "../functions/api/customers.js";
import { onRequestGet as quote } from "../functions/api/quotes/public.js";

test("private customer fields persist, respect access and stay outside public quotes", async t => {
  const dir = mkdtempSync(join(tmpdir(),"customer-profile-"));
  const file = join(dir,"db.sqlite");
  let db = openSqliteD1Database(file);
  t.after(()=>{ db.close(); rmSync(dir,{recursive:true,force:true}); });
  const sql = (query,...args)=>db.prepare(query).bind(...args).run();
  for (const f of readdirSync("migrations").filter(f=>f.endsWith(".sql")).sort()) {
    if (f.startsWith("0018")) {
      sql("INSERT INTO companies(id,name) VALUES ('a','Demo'),('b','Other')");
      sql("INSERT INTO users(id,email,password_hash,email_verified_at) VALUES ('u','u@example.invalid','disabled',unixepoch())");
      sql("INSERT INTO company_memberships(company_id,user_id,role) VALUES ('a','u','manager'),('b','u','executor')");
      sql("INSERT INTO customers(id,company_id,name,created_by) VALUES ('existing','a','Existing','u')");
    }
    db.exec(readFileSync(join("migrations",f),"utf8"));
  }
  const cookie = "__Host-ck_session="+await createSession(db,"u");
  const origin="https://test.invalid";
  const call = (method, body, companyId="a") => ({GET:onRequestGet,POST:onRequestPost,PUT:onRequestPut})[method]({
    env:{DB:db},request:new Request(origin+"/api/customers?companyId="+companyId,{
      method,headers:{Cookie:cookie,Origin:origin,"Content-Type":"application/json"},
      body:body ? JSON.stringify({companyId,...body}) : undefined
    })
  });
  const get = async id => (await (await call("GET")).json()).customers.find(c=>c.id===id);
  assert.equal((await get("existing")).notes,null);
  for (const invalid of [{address:"a".repeat(241)},{notes:"b".repeat(2001)},{notes:42}]) {
    assert.equal((await call("POST",{name:"Demo",...invalid})).status,400);
  }
  const created = await call("POST",{name:"Demo",address:"Secret Road",notes:"Private\nmessage"});
  assert.equal(created.status,201);
  const id=(await created.json()).customer.id;
  const addressFor = companyId => onRequestGet({env:{DB:db},request:new Request(
    origin+"/api/customers?companyId="+companyId+"&addressFor="+id,{headers:{Cookie:cookie}})});
  const addressResponse = await addressFor("a");
  assert.deepEqual(await addressResponse.json(),{customer:{id,address:"Secret Road"}});
  assert.equal(addressResponse.headers.get("cache-control"),"no-store");
  assert.equal((await addressFor("b")).status,403);
  const edit={customerId:id,name:"New"};
  assert.equal((await call("PUT",edit)).status,200);
  db.close();
  db=openSqliteD1Database(file);
  const saved=await get(id);
  assert.equal(saved.notes,"Private\nmessage");
  assert.equal(saved.address,"Secret Road");
  assert.equal((await call("GET",null,"b")).status,403);
  sql("UPDATE company_memberships SET role='owner' WHERE company_id='b'");
  assert.equal((await addressFor("b")).status,404);
  assert.equal((await call("PUT",{...edit,notes:"other"},"b")).status,404);
  assert.deepEqual((await (await call("GET",null,"b")).json()).customers,[]);
  sql(`INSERT INTO calculations(id,company_id,customer_id,created_by,cleaning_type,area,base_amount,total_amount)
    VALUES ('calc','a',?,'u','regular',50,4500,4500)`,id);
  const token="x".repeat(43);
  sql(`INSERT INTO public_quote_links(id,company_id,calculation_id,token_hash,expires_at,created_by)
    VALUES ('link','a','calc',?,unixepoch()+600,'u')`,await sha256(token));
  const result=await quote({request:new Request(origin+"/api/quotes/public?t="+token),env:{DB:db}});
  assert.equal(result.status,200);
  assert.doesNotMatch(await result.text(),/Secret Road|Private|"address"|"notes"/);
  assert.equal((await call("PUT",{...edit,address:"",notes:"changed"})).status,200);
  assert.equal((await get(id)).address,null);
  assert.equal((await get(id)).notes,"changed");
  sql("UPDATE company_memberships SET role='executor' WHERE company_id='a'");
  assert.equal((await call("GET")).status,403);
  assert.equal((await call("PUT",edit)).status,403);
});
