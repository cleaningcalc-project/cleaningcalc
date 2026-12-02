import { json } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden } from "../../_lib/permissions.js";
import { createDataAccess } from "../../_lib/data-access.js";
export async function onRequestGet({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,["owner","admin"])) return forbidden();
  const data=createDataAccess(env.DB);
  const members=await data.fetchMany("SELECT cm.id AS membership_id,cm.role,cm.status,cm.created_at,u.id AS user_id,u.email,u.full_name,u.phone FROM company_members cm JOIN users u ON u.id=cm.user_id WHERE cm.company_id=? ORDER BY CASE cm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'manager' THEN 2 ELSE 3 END,u.full_name COLLATE NOCASE LIMIT 500", [auth.session.company_id]);
  return json({members});
}
