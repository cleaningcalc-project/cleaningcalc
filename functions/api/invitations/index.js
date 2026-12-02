import { json, readJson, requireSameOrigin, cleanText } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden, audit } from "../../_lib/permissions.js";
import { newSessionToken, sha256 } from "../../_lib/auth.js";
import { sendEmail, appBaseUrl, emailShell, escapeHtml } from "../../_lib/email.js";
import { createDataAccess } from "../../_lib/data-access.js";

const EMAIL_RE=/^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITABLE_ROLES=["admin","manager","cleaner"];

export async function onRequestPost({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,["owner","admin"])) return forbidden();
  try {
    const body=await readJson(request);
    const data=createDataAccess(env.DB);
    const email=cleanText(body.email,254).toLowerCase();
    const role=String(body.role||"");
    if (!EMAIL_RE.test(email)) return json({error:"Enter a valid email address"},400);
    if (!INVITABLE_ROLES.includes(role)) return json({error:"Invalid invitation role"},400);
    if (auth.session.role==="admin" && role==="admin") return forbidden();
    const existing=await data.fetchOne("SELECT id,status FROM company_members WHERE company_id=? AND user_id=(SELECT id FROM users WHERE email=? COLLATE NOCASE LIMIT 1)", [auth.session.company_id,email]);
    if (existing?.status==="active") return json({error:"This person is already an active company member"},409);
    const pending=await data.fetchOne("SELECT id FROM invitations WHERE company_id=? AND email=? COLLATE NOCASE AND accepted_at IS NULL AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') LIMIT 1", [auth.session.company_id,email]);
    if (pending) return json({error:"An active invitation already exists for this email"},409);
    const token=newSessionToken(), tokenHash=await sha256(token), id=crypto.randomUUID();
    const expiresAt=new Date(Date.now()+7*24*60*60*1000).toISOString();
    await data.executeBatch([
      {sql:"INSERT INTO invitations (id,company_id,email,role,token_hash,invited_by,expires_at) VALUES (?,?,?,?,?,?,?)",params:[id,auth.session.company_id,email,role,tokenHash,auth.session.user_id,expiresAt]},
      {sql:"INSERT INTO audit_logs (id,company_id,actor_user_id,action,entity_type,entity_id,metadata_json) VALUES (?,?,?,'invitation.created','invitation',?,?)",params:[crypto.randomUUID(),auth.session.company_id,auth.session.user_id,id,JSON.stringify({email,role})]}
    ]);
    let emailSent = false;
    if (env.RESEND_API_KEY && env.RESEND_FROM_EMAIL) {
      try {
        const inviteUrl = appBaseUrl(request, env) + "/?inviteToken=" + encodeURIComponent(token) + "#account";
        const roleNames = { admin: "Администратор", manager: "Менеджер", cleaner: "Исполнитель" };
        await sendEmail(env, {
          to: email,
          subject: "Приглашение в компанию — КлинингКальк",
          html: emailShell("Вас пригласили в КлинингКальк",
            "<p>Компания <strong>" + escapeHtml(auth.session.company_name) + "</strong> приглашает вас присоединиться к команде в роли «" + roleNames[role] + "».</p>" +
            '<p><a href="' + inviteUrl + '" style="display:inline-block;padding:12px 18px;background:#1f5eff;color:#fff;text-decoration:none;border-radius:8px">Принять приглашение</a></p>' +
            "<p>Ссылка действует 7 дней и может быть использована один раз.</p>"),
          text: "Вас пригласили в компанию " + auth.session.company_name + " в роли " + roleNames[role] + ". Откройте ссылку (действует 7 дней): " + inviteUrl
        });
        emailSent = true;
      } catch {
        emailSent = false;
      }
    }
    // The raw token is returned only once to an authorized company owner/admin.
    return json({ok:true,emailSent,invitation:{id,email,role,token,expiresAt,acceptEndpoint:"/api/invitations/accept"}},201);
  } catch {
    return json({error:"Unable to create invitation"},400);
  }
}
