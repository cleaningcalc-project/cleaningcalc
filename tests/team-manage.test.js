import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestPost } from "../functions/api/team/manage.js";

function makeDb({ actorRole = "owner", targetRole = "manager", invitationRole = "manager" } = {}) {
 const calls=[];
 return { calls, async batch(statements) { calls.push(...statements.map(stmt=>({sql:stmt.sql,values:stmt.boundValues()}))); return statements.map(()=>({meta:{changes:1}})); }, prepare(sql) {
  let values=[];
  const stmt={sql,bind(...args){values=args;return stmt;},boundValues(){return values;},
   async first(){
    if(sql.includes("FROM sessions s"))return {id:"owner-1",email:"owner@example.test",full_name:"Owner"};
    if(sql.includes("SELECT role FROM company_memberships") && values[1]==="owner-1")return {role:actorRole};
    if(sql.includes("SELECT role FROM company_memberships"))return targetRole?{role:targetRole}:null;
    if(sql.includes("SELECT role FROM invitations"))return invitationRole?{role:invitationRole}:null;
    if(sql.includes("SELECT attempts"))return {attempts:1};
    return null;
   },
   async run(){calls.push({sql,values});return {meta:{changes:1}};}
  };return stmt;
 }};
}
function req(body){return new Request("https://preview.example.test/api/team/manage",{method:"POST",headers:{Cookie:"__Host-ck_session=test-session",Origin:"https://preview.example.test","Content-Type":"application/json","CF-Connecting-IP":"127.0.0.1"},body:JSON.stringify({companyId:"company-1",...body})});}

test("owner can change a manager role",async()=>{const db=makeDb();const r=await onRequestPost({request:req({action:"change_role",userId:"worker-1",role:"executor"}),env:{DB:db}});assert.equal(r.status,200);assert.match(db.calls.at(-1).sql,/UPDATE company_memberships SET role/);});
test("administrator cannot promote a manager to administrator",async()=>{const db=makeDb({actorRole:"administrator"});const r=await onRequestPost({request:req({action:"change_role",userId:"worker-1",role:"administrator"}),env:{DB:db}});assert.equal(r.status,403);assert.equal(db.calls.filter(call=>/^(UPDATE company_memberships|DELETE FROM invitations)/.test(call.sql)).length,0);});
test("administrator cannot deactivate another administrator",async()=>{const db=makeDb({actorRole:"administrator",targetRole:"administrator"});const r=await onRequestPost({request:req({action:"deactivate_member",userId:"admin-2"}),env:{DB:db}});assert.equal(r.status,403);assert.equal(db.calls.filter(call=>/^(UPDATE company_memberships|DELETE FROM invitations)/.test(call.sql)).length,0);});
test("owner cannot change their own role through the team endpoint",async()=>{const db=makeDb();const r=await onRequestPost({request:req({action:"change_role",userId:"owner-1",role:"manager"}),env:{DB:db}});assert.equal(r.status,400);assert.equal(db.calls.filter(call=>/^(UPDATE company_memberships|DELETE FROM invitations)/.test(call.sql)).length,0);});
test("owner can cancel a pending invitation and clean up its unverified invitation-only account",async()=>{const db=makeDb();const r=await onRequestPost({request:req({action:"cancel_invitation",invitationId:"invite-1"}),env:{DB:db}});assert.equal(r.status,200);assert.equal(db.calls.length>=2,true);assert.match(db.calls.at(-2).sql,/DELETE FROM users/);assert.match(db.calls.at(-2).sql,/email_verified_at IS NULL/);assert.match(db.calls.at(-2).sql,/NOT EXISTS/);assert.match(db.calls.at(-1).sql,/DELETE FROM invitations/);});
test("administrator cannot cancel an administrator invitation",async()=>{const db=makeDb({actorRole:"administrator",invitationRole:"administrator"});const r=await onRequestPost({request:req({action:"cancel_invitation",invitationId:"invite-1"}),env:{DB:db}});assert.equal(r.status,403);assert.equal(db.calls.filter(call=>/^(UPDATE company_memberships|DELETE FROM invitations)/.test(call.sql)).length,0);});


test("deactivating a member disables only their membership in the selected company", async () => {
 const db=makeDb({actorRole:"owner",targetRole:"manager"});
 const r=await onRequestPost({
  request:req({action:"deactivate_member",userId:"worker-1"}),
  env:{DB:db}
 });
 assert.equal(r.status,200);
 const update=db.calls.find(call=>call.sql.includes("UPDATE company_memberships SET is_active = 0"));
 assert.ok(update,"membership must be deactivated");
 assert.match(update.sql,/company_id = \?/);
 assert.match(update.sql,/user_id = \?/);
 assert.match(update.sql,/is_active = 1/);
 assert.deepEqual(update.values,["company-1","worker-1","manager","owner-1","owner"]);
 assert.match(update.sql,/actor_membership\.is_active = 1/);
 assert.match(update.sql,/actor_membership\.role = \?/);
 assert.equal(db.calls.some(call=>call.sql.includes("UPDATE sessions")||call.sql.includes("DELETE FROM sessions")),false,
  "deactivation must not revoke the user's sessions for other companies");
});


test("deactivating an executor returns assigned and in-progress orders to the manager queue atomically", async () => {
 const db=makeDb({actorRole:"owner",targetRole:"executor"});
 const r=await onRequestPost({
  request:req({action:"deactivate_member",userId:"worker-1"}),
  env:{DB:db}
 });
 assert.equal(r.status,200);
 const eventWrites=db.calls.filter(call=>call.sql.includes("INSERT INTO order_events"));
 assert.equal(eventWrites.length,2);
 assert.ok(eventWrites.every(call=>call.sql.includes("status IN ('assigned', 'in_progress')")));
 assert.ok(eventWrites.every(call=>call.sql.includes("m.role = 'executor'")),"order release events must re-check the current executor role");
 const reset=db.calls.find(call=>call.sql.includes("UPDATE orders SET assigned_to = NULL"));
 assert.ok(reset);
 assert.match(reset.sql,/status = 'new'/);
 assert.match(reset.sql,/m\.role = 'executor'/,"order release must be conditional on the current role");
 const deactivate=db.calls.find(call=>call.sql.includes("UPDATE company_memberships SET is_active = 0"));
 assert.ok(deactivate);
});

test("changing an executor to a manager returns their active orders to the queue", async () => {
 const db=makeDb({actorRole:"owner",targetRole:"executor"});
 const r=await onRequestPost({
  request:req({action:"change_role",userId:"worker-1",role:"manager"}),
  env:{DB:db}
 });
 assert.equal(r.status,200);
 assert.equal(db.calls.filter(call=>call.sql.includes("INSERT INTO order_events")).length,2);
 assert.ok(db.calls.some(call=>call.sql.includes("UPDATE orders SET assigned_to = NULL")));
 assert.ok(db.calls.some(call=>call.sql.includes("UPDATE company_memberships SET role")));
});

test("manager cannot change roles or deactivate company members", async () => {
  for (const action of [
    { action: "change_role", userId: "worker-1", role: "executor" },
    { action: "deactivate_member", userId: "worker-1" },
    { action: "cancel_invitation", invitationId: "invite-1" },
  ]) {
    const db = makeDb({ actorRole: "manager" });
    const response = await onRequestPost({
      request: req(action),
      env: { DB: db },
    });
    assert.equal(response.status, 403, action.action);
    assert.equal(db.calls.some(call => /^(UPDATE company_memberships|DELETE FROM invitations|DELETE FROM users)/.test(call.sql)), false);
  }
});

test("administrator may promote an executor to manager but cannot grant owner privileges", async () => {
  const db = makeDb({ actorRole: "administrator", targetRole: "executor" });
  const allowed = await onRequestPost({
    request: req({ action: "change_role", userId: "worker-1", role: "manager" }),
    env: { DB: db },
  });
  assert.equal(allowed.status, 200);
  assert.match(db.calls.at(-1).sql, /UPDATE company_memberships SET role/);

  const deniedDb = makeDb({ actorRole: "administrator", targetRole: "manager" });
  const denied = await onRequestPost({
    request: req({ action: "change_role", userId: "worker-1", role: "owner" }),
    env: { DB: deniedDb },
  });
  assert.equal(denied.status, 400);
  assert.equal(deniedDb.calls.some(call => call.sql.includes("UPDATE company_memberships SET role")), false);
});

test("team management rejects missing database and unauthenticated requests", async () => {
  const unavailable = await onRequestPost({
    request: req({ action: "change_role", userId: "worker-1", role: "executor" }),
    env: {},
  });
  assert.equal(unavailable.status, 503);

  const unauthenticatedDb = {
    prepare(sql) {
      const stmt = {
        bind() { return stmt; },
        async first() { return null; },
        async run() { assert.fail("unauthenticated request must not write"); },
      };
      return stmt;
    },
  };
  const unauthenticated = await onRequestPost({
    request: req({ action: "change_role", userId: "worker-1", role: "executor" }),
    env: { DB: unauthenticatedDb },
  });
  assert.equal(unauthenticated.status, 401);
});

test("team management rejects cross-origin requests before session or database writes", async () => {
  const db = makeDb();
  const crossOrigin = new Request("https://preview.example.test/api/team/manage", {
    method: "POST",
    headers: {
      Origin: "https://attacker.example",
      Cookie: "__Host-ck_session=test-session",
      "Content-Type": "application/json",
      "CF-Connecting-IP": "127.0.0.1",
    },
    body: JSON.stringify({ companyId: "company-1", action: "deactivate_member", userId: "worker-1" }),
  });
  const response = await onRequestPost({ request: crossOrigin, env: { DB: db } });
  assert.equal(response.status, 403);
  assert.equal(db.calls.length, 0);
});

test("unknown membership roles cannot manage company team", async () => {
  const db = makeDb({ actorRole: "unexpected-role" });
  const response = await onRequestPost({
    request: req({ action: "deactivate_member", userId: "worker-1" }),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.calls.some(call => /^(UPDATE company_memberships|DELETE FROM invitations|DELETE FROM users)/.test(call.sql)), false);
});


test("team mutations recheck the actor's active management membership inside each write", async () => {
 const db=makeDb({actorRole:"owner",targetRole:"executor"});
 const response=await onRequestPost({
  request:req({action:"deactivate_member",userId:"worker-1"}),
  env:{DB:db}
 });
 assert.equal(response.status,200);
 const mutations=db.calls.filter(call =>
  call.sql.includes("INSERT INTO order_events") ||
  call.sql.includes("UPDATE orders SET assigned_to = NULL") ||
  call.sql.includes("UPDATE company_memberships SET is_active = 0")
 );
 assert.equal(mutations.length,4);
 for (const mutation of mutations) {
  assert.match(mutation.sql,/actor_membership\.user_id = \?/);
  assert.match(mutation.sql,/actor_membership\.is_active = 1/);
  assert.match(mutation.sql,/actor_membership\.role = \?/);
  assert.equal(mutation.values.at(-2),"owner-1");
  assert.equal(mutation.values.at(-1),"owner");
 }
 const orderMutations=mutations.filter(call=>call.sql.includes("orders"));
 for (const mutation of orderMutations) {
  assert.match(mutation.sql,/m\.is_active = 1/,"inactive executors must not retain active order assignments");
 }
});


test("invitation cancellation rechecks exact actor role in both cleanup writes", async () => {
 const db=makeDb({actorRole:"owner"});
 const response=await onRequestPost({request:req({action:"cancel_invitation",invitationId:"invite-1"}),env:{DB:db}});
 assert.equal(response.status,200);
 const writes=db.calls.filter(call=>call.sql.startsWith("DELETE FROM users") || call.sql.startsWith("DELETE FROM invitations"));
 assert.equal(writes.length,2);
 for (const write of writes) {
  assert.match(write.sql,/actor_membership\.user_id = \?/);
  assert.match(write.sql,/actor_membership\.is_active = 1/);
  assert.match(write.sql,/actor_membership\.role = \?/);
  assert.equal(write.values.at(-2),"owner-1");
  assert.equal(write.values.at(-1),"owner");
 }
});

test("every executor order release write binds actor identity and exact role", async () => {
 const db=makeDb({actorRole:"administrator",targetRole:"executor"});
 const response=await onRequestPost({request:req({action:"deactivate_member",userId:"worker-1"}),env:{DB:db}});
 assert.equal(response.status,200);
 const writes=db.calls.filter(call=>call.sql.includes("INSERT INTO order_events") || call.sql.includes("UPDATE orders SET assigned_to = NULL"));
 assert.equal(writes.length,3);
 for (const write of writes) {
  assert.match(write.sql,/actor_membership\.role = \?/);
  assert.equal(write.values.at(-2),"owner-1");
  assert.equal(write.values.at(-1),"administrator");
 }
 const orderUpdate=writes.find(write=>write.sql.includes("UPDATE orders SET assigned_to = NULL"));
 assert.equal(orderUpdate.values.length,4);
});
