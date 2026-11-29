import { json } from "../../_lib/http.js";
import { getSession } from "../../_lib/auth.js";
export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  try {
    const session = await getSession(request,env);
    if (!session) return json({authenticated:false},401);
    return json({
      authenticated:true,
      user:{id:session.user_id,email:session.email,fullName:session.full_name,phone:session.phone},
      company:{id:session.company_id,name:session.company_name},
      role:session.role
    });
  } catch {
    return json({error:"Unable to read session"},500);
  }
}
