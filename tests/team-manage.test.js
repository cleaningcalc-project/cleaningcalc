import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestPost } from "../functions/api/team/manage.js";

function makeDb({ actorRole = "owner", targetRole = "manager", invitationRole = "manager", rateLimitAttempts = [1, 1] } = {}) {
 const calls=[];
 const rateLimitBuckets=[];
 let rateLimitReads=0;
 return { calls, rateLimitBuckets, async batch(statements) { calls.push(...statements.map(stmt=>({sql:stmt.sql,values:stmt.boundValues()}))); return statements.map(()=>({meta:{changes:1}})); }, prepare(sql) {
  let values=[];
  const stmt={sql,bind(...args){values=args;return stmt;},boundValues(){return values;},
   async first(){
    if(sql.includes("FROM sessions s"))return {id:"owner-1",email:"owner@example.test",full_name:"Owner"};
    if(sql.includes("SELECT role FROM company_memberships") && values[1]==="owner-1")return {role:actorRole};
    if(sql.includes("SELECT role FROM company_memberships"))return targetRole?{role:targetRole}:null;
    if(sql.includes("SELECT role FROM invitations"))return invitationRole?{role:invitationRole}:null;
    if(sql.includes("SELECT attempts")){rateLimitBuckets.push(values[0]);return {attempts:rateLimitAttempts[rateLimitReads++] ?? 1};}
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
test("owner can cancel a pending invitation and clean up its unverified invitation-only account",async()=>{const db=makeDb();const r=await onRequestPost({request:req({action:"cancel_invitation",invitationId:"invite-1"}),env:{DB:db}});assert.equal(r.status,200);assert.equal(db.calls.length>=2,true);assert.match(db.calls.at(-2).sql,/DELETE FROM users/);assert.match(db.calls.at(-2).sql,/email_verified_at IS NULL/);assert.match(db.calls.at(-2).sql,/NOT EXISTS/);assert.match(db.calls.at(-1).sql,/DELETE FROM invitations/);
 assert.match(db.calls.at(-1).sql,/actor_m\.is_active = 1/,"invitation cancellation must re-check actor authority in the DELETE");});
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
 assert.match(update.sql,/actor_m\.is_active = 1/,"the actor must still be an active company administrator at mutation time");
 assert.deepEqual(update.values,["company-1","worker-1","manager","company-1","owner-1"]);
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
 assert.ok(eventWrites.every(call=>call.sql.includes("m.is_active = 1")),"inactive executor memberships must not produce release events");
 const reset=db.calls.find(call=>call.sql.includes("UPDATE orders SET assigned_to = NULL"));
 assert.ok(reset);
 assert.match(reset.sql,/status = 'new'/);
 assert.match(reset.sql,/m\.role = 'executor'/,"order release must be conditional on the current role");
 assert.match(reset.sql,/m\.is_active = 1/,"inactive executor memberships must not release orders");
 assert.match(reset.sql,/actor_m\.is_active = 1/,"order release must re-check actor authority");
 assert.equal(reset.values.length,4,"order update must bind actor company and user");
 const deactivate=db.calls.find(call=>call.sql.includes("UPDATE company_memberships SET is_active = 0"));
 assert.ok(deactivate);
 assert.match(deactivate.sql,/actor_m\.is_active = 1/,"deactivation must re-check the actor's current authority");
});

test("changing an executor to a manager returns their active orders to the queue", async () => {
 const db=makeDb({actorRole:"owner",targetRole:"executor"});
 const r=await onRequestPost({
  request:req({action:"change_role",userId:"worker-1",role:"manager"}),
  env:{DB:db}
 });
 assert.equal(r.status,200);
 assert.equal(db.calls.filter(call=>call.sql.includes("INSERT INTO order_events")).length,2);
 const reset=db.calls.find(call=>call.sql.includes("UPDATE orders SET assigned_to = NULL"));
 assert.ok(reset);
 assert.match(reset.sql,/actor_m\.is_active = 1/,"role-change cleanup must re-check actor authority");
 assert.match(reset.sql,/m\.is_active = 1/,"role-change cleanup must require an active executor membership");
 assert.equal(reset.values.length,4);
 const roleUpdate=db.calls.find(call=>call.sql.includes("UPDATE company_memberships SET role"));
 assert.ok(roleUpdate);
 assert.match(roleUpdate.sql,/actor_m\.is_active = 1/,"role changes must re-check the actor's current authority");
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

test("team management enforces an independent per-account rate limit", async () => {
 const db=makeDb({rateLimitAttempts:[1,61]});
 const response=await onRequestPost({
  request:req({action:"change_role",userId:"worker-1",role:"executor"}),
  env:{DB:db}
 });
 assert.equal(response.status,429);
 assert.deepEqual(await response.json(),{error:"too_many_requests"});
 assert.equal(db.rateLimitBuckets.length,2,"both IP and account buckets must be checked");
 assert.notEqual(db.rateLimitBuckets[0],db.rateLimitBuckets[1],"the account bucket must be distinct from the IP bucket");
 assert.equal(db.calls.some(call=>call.sql.includes("UPDATE company_memberships SET role")),false,
  "rate-limited account must not mutate team membership");
});

test("role grant SQL preserves owner-only administrator assignment after actor demotion", async () => {
  const db = makeDb({ actorRole: "owner", targetRole: "manager" });
  const response = await onRequestPost({
    request: req({ action: "change_role", userId: "worker-1", role: "administrator" }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const update = db.calls.find(call => call.sql.includes("UPDATE company_memberships SET role"));
  assert.ok(update);
  assert.match(update.sql, /actor_m\.role = 'owner'/);
  assert.match(update.sql, /actor_m\.role = 'administrator'[\s\S]*AND \? != 'administrator'/);
  assert.equal(update.values.at(-1), "administrator");
});

test("administrator cannot deactivate a manager after target privilege changes to administrator", async () => {
  const db = makeDb({ actorRole: "administrator", targetRole: "manager" });
  const response = await onRequestPost({
    request: req({ action: "deactivate_member", userId: "worker-1" }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const update = db.calls.find(call => call.sql.includes("UPDATE company_memberships SET is_active = 0"));
  assert.ok(update);
  assert.match(update.sql, /company_memberships\.role IN \('manager', 'executor'\)/);
});

test("administrator invitation cancellation rechecks invitation privilege in the DELETE", async () => {
  const db = makeDb({ actorRole: "owner", invitationRole: "administrator" });
  const response = await onRequestPost({
    request: req({ action: "cancel_invitation", invitationId: "invite-1" }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const deleteInvitation = db.calls.find(call => call.sql.includes("DELETE FROM invitations"));
  assert.ok(deleteInvitation);
  assert.match(deleteInvitation.sql, /invitations\.role != 'administrator'/);
  const cleanup = db.calls.find(call => call.sql.includes("DELETE FROM users"));
  assert.ok(cleanup);
  assert.match(cleanup.sql, /allowed_i\.role != 'administrator'/);
  assert.equal(cleanup.values.at(-3), "invite-1");
});


test("administrator role update atomically rechecks the target's current role", async () => {
  const db = makeDb({ actorRole: "administrator", targetRole: "manager" });
  const response = await onRequestPost({
    request: req({ action: "change_role", userId: "worker-1", role: "executor" }),
    env: { DB: db },
  });
  assert.equal(response.status, 200);
  const update = db.calls.find(call => call.sql.includes("UPDATE company_memberships SET role"));
  assert.ok(update);
  assert.match(update.sql, /company_memberships\.role IN \('manager', 'executor'\)/);
  assert.match(update.sql, /actor_m\.role = 'administrator'/);
});
