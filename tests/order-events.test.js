import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet } from "../functions/api/orders/events.js";

const USER={id:"user-1",email:"user@example.test",full_name:"Test User"};
function db({role="manager",assignedTo="user-1",orderExists=true}={}){
 const calls=[];
 const firstCalls=[];
 return {calls,firstCalls,prepare(sql){let values=[];const stmt={
  bind(...args){values=args;return stmt;},
  async first(){
   firstCalls.push({sql,values});
   if(sql.includes("FROM sessions s"))return USER;
   if(sql.startsWith("SELECT role FROM company_memberships")&&sql.includes("is_active = 1"))return {role};
   if(sql.includes("FROM orders o"))return orderExists?{assignedTo}:null;
   return null;
  },
  async all(){calls.push({sql,values});return {results:[{id:"event-1",eventType:"created"}]};}
 };return stmt;}};
}
function req(url){return new Request("https://preview.example.test"+url,{headers:{Cookie:"__Host-ck_session=session"}});}

test("owner, administrator and manager can read activity history for orders in their company",async()=>{
 for (const role of ["owner","administrator","manager"]) {
  const database=db({role});
  const response=await onRequestGet({request:req("/api/orders/events?companyId=company-1&orderId=order-1"),env:{DB:database}});
  assert.equal(response.status,200,role);
  assert.equal((await response.json()).events[0].eventType,"created");
  assert.match(database.calls[0].sql,/e\.company_id = \? AND e\.order_id = \?/);
  assert.deepEqual(database.calls[0].values,[0,0,0,"company-1","order-1","user-1",role]);
 }
});

test("executor can read history only for an order assigned to them",async()=>{
 const denied=await onRequestGet({request:req("/api/orders/events?companyId=company-1&orderId=order-1"),env:{DB:db({role:"executor",assignedTo:"other"})}});
 assert.equal(denied.status,403);
 const allowed=await onRequestGet({request:req("/api/orders/events?companyId=company-1&orderId=order-1"),env:{DB:db({role:"executor"})}});
 assert.equal(allowed.status,200);
});

test("executor history query rechecks current assignment atomically against reassignment races",async()=>{
 const database=db({role:"executor"});
 const response=await onRequestGet({request:req("/api/orders/events?companyId=company-1&orderId=order-1"),env:{DB:database}});
 assert.equal(response.status,200);
 assert.match(database.calls[0].sql,/EXISTS \(SELECT 1 FROM orders current_order/);
 assert.match(database.calls[0].sql,/current_order\.assigned_to = \?/);
 assert.deepEqual(database.calls[0].values,[1,1,1,"company-1","order-1","user-1","executor","user-1"]);
 assert.match(database.calls[0].sql,/CASE WHEN \? = 1 THEN NULL ELSE u\.email END AS actorEmail/);
 assert.match(database.calls[0].sql,/e\.event_type = 'assigned'[\s\S]*THEN COALESCE\(old_u\.full_name/);
});

test("order history does not disclose orders from another company",async()=>{
 const response=await onRequestGet({request:req("/api/orders/events?companyId=company-1&orderId=foreign-order"),env:{DB:db({orderExists:false})}});
 assert.equal(response.status,404);
});

test("order history resolves executor ids to names and returns readable event values",async()=>{
 const database=db();
 const response=await onRequestGet({request:req("/api/orders/events?companyId=company-1&orderId=order-1"),env:{DB:database}});
 assert.equal(response.status,200);
 assert.match(database.calls[0].sql,/old_u\.full_name/);
 assert.match(database.calls[0].sql,/new_u\.full_name/);
 assert.match(database.calls[0].sql,/oldLabel/);
 assert.match(database.calls[0].sql,/newLabel/);
});

test("order history requires an authenticated session and active company membership",async()=>{
 const unauthenticated={prepare(sql){const stmt={bind(){return stmt;},async first(){return null;},async all(){assert.fail("history query must not run");}};return stmt;}};
 const noMembership={prepare(sql){const stmt={bind(){return stmt;},async first(){if(sql.includes("FROM sessions s"))return USER;return null;},async all(){assert.fail("history query must not run");}};return stmt;}};
 const request=req("/api/orders/events?companyId=company-1&orderId=order-1");
 const unauth=await onRequestGet({request,env:{DB:unauthenticated}});
 assert.equal(unauth.status,401);
 const forbidden=await onRequestGet({request,env:{DB:noMembership}});
 assert.equal(forbidden.status,403);
});

test("order history requires both company and order identifiers",async()=>{
 for(const query of ["orderId=order-1","companyId=company-1",""]) {
  const response=await onRequestGet({request:req("/api/orders/events?"+query),env:{DB:db()}});
  assert.equal(response.status,400,query);
 }
});


test("order history denies unknown membership roles before reading order data", async () => {
  const database = db({ role: "unexpected-role" });
  const response = await onRequestGet({
    request: req("/api/orders/events?companyId=company-1&orderId=order-1"),
    env: { DB: database },
  });
  assert.equal(response.status, 403);
  assert.equal(database.calls.length, 0);
});


test("order history query rechecks active membership and role after the initial access check",async()=>{
 const database=db({role:"manager"});
 const response=await onRequestGet({request:req("/api/orders/events?companyId=company-1&orderId=order-1"),env:{DB:database}});
 assert.equal(response.status,200);
 const query=database.calls[0];
 assert.match(query.sql,/EXISTS \(\s*SELECT 1 FROM company_memberships actor_m[\s\S]*actor_m\.is_active = 1 AND actor_m\.role = \?/);
 assert.deepEqual(query.values.slice(-2),["user-1","manager"]);
});


test("order existence lookup rechecks active membership and current role",async()=>{
 const database=db({role:"manager"});
 const response=await onRequestGet({request:req("/api/orders/events?companyId=company-1&orderId=order-1"),env:{DB:database}});
 assert.equal(response.status,200);
 const lookup=database.firstCalls.find(call=>call.sql.includes("FROM orders o"));
 assert.ok(lookup);
 assert.match(lookup.sql,/actor_m\.is_active = 1 AND actor_m\.role = \?/);
 assert.deepEqual(lookup.values,["order-1","company-1","user-1","manager"]);
});
