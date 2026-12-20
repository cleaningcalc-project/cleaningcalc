import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,chmodSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openSqliteD1Database} from "../server/d1-adapter.js";
import {onRequestPost as register} from "../functions/api/auth/register.js";
import {onRequestPost as resend} from "../functions/api/auth/resend-verification.js";
import {onRequestPost as verify} from "../functions/api/auth/verify.js";
import {sha256,randomToken} from "../functions/api/_lib/auth.js";

const origin="https://pilot.example.test";
const owner={email:"owner@example.test",companyName:"Test",fullName:"Tester",password:"synthetic-passphrase"};
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),"owners-"));
  const config={SQLITE_PATH:join(dir,"pilot.sqlite"),PUBLIC_ORIGIN:origin,APP_ORIGIN:origin,OWNER_SIGNUP:"invite"};
  const run=(cmd,email=owner.email)=>spawnSync(process.execPath,["scripts/pilot-invite.mjs",cmd],
    {env:config,input:email+"\n",encoding:"utf8"});
  const init=spawnSync(process.execPath,["scripts/migrate-sqlite.mjs"],{env:config,encoding:"utf8"});
  assert.equal(init.status,0,init.stderr);
  chmodSync(config.SQLITE_PATH,0o600);
  const DB=openSqliteD1Database(config.SQLITE_PATH);
  t.after(()=>{DB.close();rmSync(dir,{recursive:true,force:true});});
  const env={...config,NODE_RUNTIME:"1",DB,RESEND_API_KEY:"fake",EMAIL_FROM:"service@example.test"};
  const letters=[];
  const provider=t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(url,"https://api.resend.com/emails");
    letters.push(JSON.parse(options.body));
    return Response.json({id:"synthetic"});
  });
  const issue=()=>{
    const result=run("issue");
    assert.equal(result.status,0,result.stderr);
    const link=new URL(result.stdout.trim());
    assert.equal(link.origin,origin);
    assert.equal(link.search,"");
    const token=new URLSearchParams(link.hash.slice(1)).get("owner_invite");
    assert.ok(token && !result.stderr.includes(token));
    return token;
  };
  const status=()=>{
    const result=run("status");
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout).status;
  };
  const post=(body,handler=register)=>handler({env,request:new Request(origin+"/api/auth/test",{
    method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)
  })});
  return {DB,env,letters,provider,run,issue,status,post};
}

test("owner signup requires the matching invitation and separate verification, then admits staff",async t=>{
  const {DB,post,issue,letters,status,run}=setup(t);
  const token=issue();
  assert.equal(status(),"pending");
  assert.equal(DB.prepare("SELECT token_hash FROM owner_invitations").first().token_hash,await sha256(token));
  assert.equal((await post(owner)).status,403);
  const form={...owner,ownerInviteToken:token};
  assert.equal((await post({...form,email:"other@example.test"})).status,403);
  assert.equal(letters.length,0);
  assert.equal((await post({...form,email:owner.email.toUpperCase()})).status,202);
  assert.equal(status(),"used");
  assert.notEqual(run("issue").status,0);
  assert.equal((await post(form)).status,403);
  assert.equal(DB.prepare("SELECT email_verified_at FROM users").first().email_verified_at,null);
  assert.equal((await post({token},verify)).status,400);
  const verification=letters[0].html.match(/verify_email=([^"]+)/)[1];
  assert.equal((await post({token:verification},verify)).status,200);
  const invitationToken=randomToken();
  DB.prepare(`INSERT INTO invitations(id,company_id,email,role,token_hash,invited_by,expires_at)
    SELECT 'invite',company_id,'team@example.test','manager',?,user_id,unixepoch()+600 FROM company_memberships`)
    .bind(await sha256(invitationToken)).run();
  assert.equal((await post({...owner,email:"team@example.test",invitationToken})).status,202);
  assert.equal(DB.prepare("SELECT COUNT(*) n FROM companies").first().n,1);
});

test("replaced, revoked, expired and concurrently revoked invites cannot create a company",async t=>{
  const {DB,post,issue,letters,run,status}=setup(t);
  const apply=token=>post({...owner,ownerInviteToken:token});
  const first=issue(),second=issue();
  assert.equal((await apply(first)).status,403);
  assert.equal(run("revoke").status,0);
  assert.equal(status(),"revoked");
  assert.equal((await apply(second)).status,403);
  const third=issue();
  DB.exec("UPDATE owner_invitations SET issued_at=unixepoch()-100,expires_at=unixepoch()-1");
  assert.equal(status(),"expired");
  assert.equal((await apply(third)).status,403);
  const last=issue();
  const batch=DB.batch.bind(DB);
  DB.batch=statements=>{
    DB.exec("UPDATE owner_invitations SET revoked_at=unixepoch()");
    return batch(statements);
  };
  assert.equal((await apply(last)).status,409);
  for(const name of ["users","companies","company_settings","company_memberships","email_verification_tokens"]){
    assert.equal(DB.prepare("SELECT count(*) n FROM "+name).first().n,0);
  }
  assert.equal(letters.length,0);
});

test("an undelivered verification can be resent without another invitation",async t=>{
  const {post,issue,provider,status,letters}=setup(t);
  provider.mock.mockImplementationOnce(async()=>new Response(null,{status:503}));
  const reply=await post({...owner,ownerInviteToken:issue()});
  assert.equal((await reply.json()).verificationEmailSent,false);
  assert.equal(status(),"used");
  assert.equal((await post(owner,resend)).status,202);
  assert.equal((await post({token:letters[0].html.match(/verify_email=([^"]+)/)[1]},verify)).status,200);
});

test("failed company setup rolls back invite use and closed mode denies owner signup",async t=>{
  const {post,DB,env,issue,status}=setup(t);
  const form={...owner,ownerInviteToken:issue()};
  env.OWNER_SIGNUP="closed";
  assert.equal((await post(form)).status,403);
  env.OWNER_SIGNUP="invite";
  DB.exec("CREATE TRIGGER reject_settings BEFORE INSERT ON company_settings BEGIN SELECT RAISE(ABORT,'test'); END");
  assert.equal((await post(form)).status,409);
  DB.exec("DROP TRIGGER reject_settings");
  assert.equal(status(),"pending");
  assert.equal((await post(form)).status,202);
  assert.equal(status(),"used");
});

test("operator send keeps links out of logs and invalidates unconfirmed deliveries",t=>{
  const {env,status}=setup(t);
  const {DB,...config}=env;
  const send=code=>{
    const mock=`globalThis.fetch=async (url,options)=>{
      const message=JSON.parse(options.body);
      if(url!=="https://api.resend.com/emails" || message.to[0]!==${JSON.stringify(owner.email)} ||
        !message.text.includes("${origin}/auth.html#owner_invite=")) process.exit(23);
      return new Response(null,{status:${code}});
    }`;
    const result=spawnSync(process.execPath,["--import","data:text/javascript,"+encodeURIComponent(mock),
      "scripts/pilot-invite.mjs","send"],{env:config,input:owner.email+"\n",encoding:"utf8"});
    assert.doesNotMatch(result.stdout+result.stderr,/owner_invite=|owner@example/);
    return result.status;
  };
  assert.equal(send(200),0);
  assert.equal(status(),"pending");
  assert.equal(send(503),1);
  assert.equal(status(),"revoked");
});

test("unauthenticated session exposes only the applicable registration policy",async t=>{
  const {onRequestGet}=await import("../functions/api/auth/me.js");
  const {env}=setup(t);
  const request=new Request(origin+"/api/auth/me");
  for(const [setting,expected] of [["invite","invite"],["closed","closed"],["typo","closed"],["open",null],[undefined,null]]){
    const response=await onRequestGet({env:{...env,OWNER_SIGNUP:setting},request});
    assert.equal(response.status,401);
    assert.deepEqual(await response.json(),expected ? {authenticated:false,ownerSignup:expected} : {authenticated:false});
  }
});
