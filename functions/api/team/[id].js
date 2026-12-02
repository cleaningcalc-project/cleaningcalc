import { json, readJson, requireSameOrigin } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden, audit } from "../../_lib/permissions.js";
import { createDataAccess } from "../../_lib/data-access.js";
const ROLES=["admin","manager","cleaner"];
export async function onRequestPatch({request,env,params}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,["owner","admin"])) return forbidden();
  try {
    const body=await readJson(request);
    const data=createDataAccess(env.DB);
    const role=String(body.role||"");
    if (!ROLES.includes(role)) return json({error:"Invalid team role"},400);
    if (auth.session.role==="admin" && role==="admin") return forbidden();
    const member=await data.fetchOne("SELECT id,user_id,role,status FROM company_members WHERE id=? AND company_id=?", [params.id,auth.session.company_id]);
    if (!member || member.status!=="active") return json({error:"Team member not found"},404);
    if (member.role==="owner" || (auth.session.role==="admin" && member.role==="admin")) return forbidden();
    await data.execute("UPDATE company_members SET role=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND company_id=?", [role,params.id,auth.session.company_id]);
    await audit(env,auth.session,"team.role_changed","company_member",params.id,{from:member.role,to:role});
    return json({ok:true});
  } catch {
    return json({error:"Unable to update team member"},400);
  }
}
export async function onRequestDelete({request,env,params}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,["owner","admin"])) return forbidden();
  const data=createDataAccess(env.DB);
  const member=await data.fetchOne("SELECT id,user_id,role,status FROM company_members WHERE id=? AND company_id=?", [params.id,auth.session.company_id]);
  if (!member || member.status!=="active") return json({error:"Team member not found"},404);
  if (member.role==="owner" || member.user_id===auth.session.user_id || (auth.session.role==="admin" && member.role==="admin")) return forbidden();
  try {
    await data.executeBatch([
      {sql:"UPDATE company_members SET status='disabled',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND company_id=?",params:[params.id,auth.session.company_id]},
      {sql:"UPDATE orders SET assigned_to=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE company_id=? AND assigned_to=? AND status IN ('new','scheduled','in_progress')",params:[auth.session.company_id,params.id]},
      {sql:"INSERT INTO audit_logs (id,company_id,actor_user_id,action,entity_type,entity_id,metadata_json) VALUES (?,?,?,'team.member_removed','company_member',?,?)",params:[crypto.randomUUID(),auth.session.company_id,auth.session.user_id,params.id,JSON.stringify({role:member.role})]}
    ]);
    return json({ok:true});
  } catch {
    return json({error:"Unable to remove team member"},400);
  }
}
