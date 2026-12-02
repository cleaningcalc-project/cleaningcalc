import { json } from "../../_lib/http.js";
import { getSession } from "../../_lib/auth.js";
import { createDataAccess } from "../../_lib/data-access.js";
export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  try {
    const session = await getSession(request,env);
    if (!session) return json({authenticated:false},401);
    const data=createDataAccess(env.DB);
    const memberships=await data.fetchMany("SELECT c.id,c.name,cm.role,cm.id AS membership_id FROM company_members cm JOIN companies c ON c.id=cm.company_id WHERE cm.user_id=? AND cm.status='active' AND c.status='active' ORDER BY c.name COLLATE NOCASE", [session.user_id]);
    return json({
      authenticated:true,
      user:{id:session.user_id,email:session.email,fullName:session.full_name,phone:session.phone},
      company:{id:session.company_id,name:session.company_name},
      role:session.role,
      companies:memberships
    });
  } catch {
    return json({error:"Unable to read session"},500);
  }
}
