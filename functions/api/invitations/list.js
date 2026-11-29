import { json } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden } from "../../_lib/permissions.js";

export async function onRequestGet({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,["owner","admin"])) return forbidden();

  const result=await env.DB.prepare(
    "SELECT id,email,role,created_at,expires_at,accepted_at,CASE WHEN accepted_at IS NOT NULL THEN 'accepted' WHEN expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN 'expired' ELSE 'pending' END AS status FROM invitations WHERE company_id=? ORDER BY created_at DESC LIMIT 100"
  ).bind(auth.session.company_id).all();

  return json({invitations:result.results||[]});
}

export async function onRequestPost({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,["owner","admin"])) return forbidden();
  return json({error:"Method not allowed"},405);
}
