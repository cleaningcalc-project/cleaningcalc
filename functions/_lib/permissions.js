import { json } from "./http.js";
import { getSession } from "./auth.js";

export async function requireSession(request, env) {
  const session = await getSession(request, env);
  if (!session) return { response: json({ error: "Authentication required" }, 401) };
  return { session };
}
export function hasRole(session, roles) {
  return roles.includes(session.role);
}
export function forbidden() {
  return json({ error: "You do not have permission to perform this action" }, 403);
}
export async function audit(env, session, action, entityType, entityId, metadata = null) {
  await env.DB.prepare(
    "INSERT INTO audit_logs (id,company_id,actor_user_id,action,entity_type,entity_id,metadata_json) VALUES (?,?,?,?,?,?,?)"
  ).bind(crypto.randomUUID(), session.company_id, session.user_id, action, entityType, entityId || null,
    metadata ? JSON.stringify(metadata) : null).run();
}
