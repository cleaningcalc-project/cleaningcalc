import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet } from "../functions/api/team/members.js";
const USER = { id: "owner-1", email: "owner@example.test", full_name: "Owner" };
function makeDb(role = "owner") {
 return { prepare(sql) {
  let values=[];
  const stmt={bind(...args){values=args;return stmt;},
   async first(){if(sql.includes("FROM sessions s"))return USER;if(sql.includes("FROM company_memberships")&&sql.includes("LIMIT 1"))return values[0]==="company-1"?{role}:null;return null;},
   async all(){if(sql.includes("JOIN users"))return {results:[{userId:"owner-1",email:"owner@example.test",role:"owner",joinedAt:1}]};if(sql.includes("FROM invitations"))return {results:[{id:"invite-1",email:"staff@example.test",role:"manager",invitedAt:2,expiresAt:9999999999}]};return {results:[]};}
  };return stmt;
 }};
}
function req(id="company-1"){return new Request(`https://preview.example.test/api/team/members?companyId=${id}`,{headers:{Cookie:"__Host-ck_session=test-session"}});}
test("owner can list active members and pending invitations",async()=>{const r=await onRequestGet({request:req(),env:{DB:makeDb()}});assert.equal(r.status,200);const b=await r.json();assert.equal(b.members[0].role,"owner");assert.equal(b.invitations[0].email,"staff@example.test");});
test("manager cannot read team roster",async()=>{const r=await onRequestGet({request:req(),env:{DB:makeDb("manager")}});assert.equal(r.status,403);});
test("membership in another company does not grant roster access",async()=>{const r=await onRequestGet({request:req("other-company"),env:{DB:makeDb()}});assert.equal(r.status,403);});

test("administrator can read the roster but manager and executor cannot", async () => {
 for (const role of ["administrator"]) {
  const response=await onRequestGet({request:req(),env:{DB:makeDb(role)}});
  assert.equal(response.status,200);
 }
 for (const role of ["manager","executor"]) {
  const response=await onRequestGet({request:req(),env:{DB:makeDb(role)}});
  assert.equal(response.status,403);
 }
});

test("team roster rejects missing company membership before querying members", async () => {
 const database=makeDb();
 const response=await onRequestGet({request:req("other-company"),env:{DB:database}});
 assert.equal(response.status,403);
});


test("team roster and invitations re-check active administrator access in each data query", async () => {
 const statements=[];
 const database={prepare(sql){
  let values=[];
  const statement={
   bind(...args){values=args;return statement;},
   async first(){
    if(sql.includes("FROM sessions s")) return USER;
    if(sql.includes("FROM company_memberships")) return {role:"owner"};
    return null;
   },
   async all(){
    statements.push({sql,values});
    return {results:[]};
   }
  };
  return statement;
 }};
 const response=await onRequestGet({request:req(),env:{DB:database}});
 assert.equal(response.status,200);
 assert.equal(statements.length,2);
 for(const query of statements){
  assert.match(query.sql,/EXISTS\s*\(\s*SELECT 1 FROM company_memberships actor_m/i);
  assert.match(query.sql,/actor_m\.is_active = 1/);
  assert.match(query.sql,/actor_m\.role IN \('owner', 'administrator'\)/);
  assert.deepEqual(query.values,["company-1","owner-1"]);
 }
});
