import { json, readJson, requireSameOrigin } from "../../_lib/http.js";
import { requireSession } from "../../_lib/permissions.js";
export async function onRequestPost({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  try {
    const body=await readJson(request);
    const companyId=typeof body.companyId==="string"?body.companyId:"";
    if (!companyId) return json({error:"Company is required"},400);
    const membership=await env.DB.prepare(
      "SELECT c.id,c.name,cm.role FROM company_members cm JOIN companies c ON c.id=cm.company_id WHERE cm.user_id=? AND cm.company_id=? AND cm.status='active' AND c.status='active'"
    ).bind(auth.session.user_id,companyId).first();
    if (!membership) return json({error:"Company access not found"},403);
    await env.DB.prepare("UPDATE sessions SET active_company_id=? WHERE id=? AND user_id=?")
      .bind(companyId,auth.session.session_id,auth.session.user_id).run();
    return json({ok:true,company:{id:membership.id,name:membership.name},role:membership.role});
  } catch {
    return json({error:"Unable to switch company"},400);
  }
}
