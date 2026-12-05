import { json, getSession } from "../_lib/auth.js";

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  const companyId = new URL(request.url).searchParams.get("companyId") || "";
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);
  const membership = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1"
  ).bind(companyId, user.id).first();
  if (!membership || !["owner", "administrator", "manager"].includes(membership.role)) {
    return json({ error: "forbidden" }, 403);
  }
  const result = await env.DB.prepare(
    `SELECT u.id AS userId, u.full_name AS fullName, u.email
       FROM company_memberships m JOIN users u ON u.id = m.user_id
      WHERE m.company_id = ? AND m.is_active = 1 AND m.role = 'executor'
      ORDER BY u.full_name COLLATE NOCASE, u.email COLLATE NOCASE`
  ).bind(companyId).all();
  return json({ executors: result.results || [] });
}
