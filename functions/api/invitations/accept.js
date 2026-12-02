import { json, readJson, requireSameOrigin, cleanText } from "../../_lib/http.js";
import { getSession, hashPassword, newSessionToken, sha256, sessionCookie, enforceRateLimit } from "../../_lib/auth.js";
import { createDataAccess } from "../../_lib/data-access.js";

const EMAIL_RE=/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;

export async function onRequestPost({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  try {
    if (!await enforceRateLimit(request,env,"invitation_accept",10)) return json({error:"Too many attempts. Try again later."},429);
    const body=await readJson(request);
    const data=createDataAccess(env.DB);
    const token=typeof body.token==="string"?body.token:"";
    if (token.length<32 || token.length>200) return json({error:"Invalid invitation"},400);
    const tokenHash=await sha256(token);
    const invitation=await data.fetchOne("SELECT i.id,i.company_id,i.email,i.role,c.name AS company_name FROM invitations i JOIN companies c ON c.id=i.company_id WHERE i.token_hash=? AND i.accepted_at IS NULL AND i.claim_nonce IS NULL AND i.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND c.status='active' LIMIT 1", [tokenHash]);
    if (!invitation) return json({error:"Invitation is invalid or expired"},410);

    const session=await getSession(request,env);
    let userId,userEmail,fullName,cookie=null;
    const claimNonce=crypto.randomUUID();

    if (session) {
      if (session.email.toLowerCase()!==invitation.email.toLowerCase()) return json({error:"Sign in with the email address this invitation was sent to"},403);
      userId=session.user_id;
      userEmail=session.email;
      fullName=session.full_name;
      const active=await data.fetchOne("SELECT id FROM company_members WHERE company_id=? AND user_id=? AND status='active'", [invitation.company_id,userId]);
      if (active) return json({error:"You are already a member of this company"},409);
      const results=await data.executeBatch([
        {sql:"UPDATE invitations SET accepted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),claim_nonce=? WHERE id=? AND token_hash=? AND accepted_at IS NULL AND claim_nonce IS NULL AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')",params:[claimNonce,invitation.id,tokenHash]},
        {sql:"INSERT INTO company_members (id,company_id,user_id,role,status) SELECT ?,company_id,?,role,'active' FROM invitations WHERE id=? AND token_hash=? AND claim_nonce=? ON CONFLICT(company_id,user_id) DO UPDATE SET role=excluded.role,status='active',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",params:[crypto.randomUUID(),userId,invitation.id,tokenHash,claimNonce]},
        {sql:"UPDATE sessions SET active_company_id=? WHERE id=? AND user_id=? AND EXISTS (SELECT 1 FROM invitations WHERE id=? AND claim_nonce=?)",params:[invitation.company_id,session.session_id,userId,invitation.id,claimNonce]},
        {sql:"INSERT INTO audit_logs (id,company_id,actor_user_id,action,entity_type,entity_id) SELECT ?,?,?, 'invitation.accepted','invitation',? WHERE EXISTS (SELECT 1 FROM invitations WHERE id=? AND claim_nonce=?) AND EXISTS (SELECT 1 FROM company_members WHERE company_id=? AND user_id=? AND status='active')",params:[crypto.randomUUID(),invitation.company_id,userId,invitation.id,invitation.id,claimNonce,invitation.company_id,userId]}
      ]);
      if (Number(results[0]?.meta?.changes||0)!==1 || Number(results[1]?.meta?.changes||0)!==1 || Number(results[2]?.meta?.changes||0)!==1) return json({error:"Invitation was already used or expired"},410);
    } else {
      const existing=await data.fetchOne("SELECT id FROM users WHERE email=? COLLATE NOCASE LIMIT 1", [invitation.email]);
      if (existing) return json({error:"This email already has an account. Sign in first, then accept the invitation."},401);
      fullName=cleanText(body.fullName,100);
      const password=typeof body.password==="string"?body.password:"";
      if (!fullName || !EMAIL_RE.test(invitation.email)) return json({error:"A full name is required"},400);
      if (password.length<12 || password.length>128) return json({error:"Password must be 12–128 characters"},400);
      userId=crypto.randomUUID();
      userEmail=invitation.email;
      const passwordHash=await hashPassword(password);
      const newToken=newSessionToken(), tokenDigest=await sha256(newToken);
      const sessionId=crypto.randomUUID();
      const results=await data.executeBatch([
        {sql:"UPDATE invitations SET accepted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),claim_nonce=? WHERE id=? AND token_hash=? AND accepted_at IS NULL AND claim_nonce IS NULL AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')",params:[claimNonce,invitation.id,tokenHash]},
        {sql:"INSERT INTO users (id,email,password_hash,full_name) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM invitations WHERE id=? AND token_hash=? AND claim_nonce=?)",params:[userId,userEmail,passwordHash,fullName,invitation.id,tokenHash,claimNonce]},
        {sql:"INSERT INTO company_members (id,company_id,user_id,role,status) SELECT ?,company_id,?,role,'active' FROM invitations WHERE id=? AND token_hash=? AND claim_nonce=?",params:[crypto.randomUUID(),userId,invitation.id,tokenHash,claimNonce]},
        {sql:"INSERT INTO sessions (id,user_id,active_company_id,token_hash,expires_at) SELECT ?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 days') WHERE EXISTS (SELECT 1 FROM invitations WHERE id=? AND claim_nonce=?) AND EXISTS (SELECT 1 FROM company_members WHERE company_id=? AND user_id=? AND status='active')",params:[sessionId,userId,invitation.company_id,tokenDigest,invitation.id,claimNonce,invitation.company_id,userId]},
        {sql:"INSERT INTO audit_logs (id,company_id,actor_user_id,action,entity_type,entity_id) SELECT ?,?,?, 'invitation.accepted','invitation',? WHERE EXISTS (SELECT 1 FROM invitations WHERE id=? AND claim_nonce=?) AND EXISTS (SELECT 1 FROM company_members WHERE company_id=? AND user_id=? AND status='active')",params:[crypto.randomUUID(),invitation.company_id,userId,invitation.id,invitation.id,claimNonce,invitation.company_id,userId]}
      ]);
      if (Number(results[0]?.meta?.changes||0)!==1 || Number(results[1]?.meta?.changes||0)!==1 || Number(results[2]?.meta?.changes||0)!==1 || Number(results[3]?.meta?.changes||0)!==1) return json({error:"Invitation was already used or expired"},410);
      cookie=sessionCookie(newToken);
    }
    return json({ok:true,company:{id:invitation.company_id,name:invitation.company_name},role:invitation.role,user:{id:userId,email:userEmail,fullName}},200,cookie?{"set-cookie":cookie}:{});
  } catch (error) {
    const message=String(error?.message||"");
    if (/UNIQUE constraint failed: users.email/i.test(message)) return json({error:"An account with this email already exists. Sign in and accept the invitation."},409);
    if (message.includes("Invalid JSON") || message.includes("Request body")) return json({error:message},400);
    return json({error:"Unable to accept invitation"},500);
  }
}
