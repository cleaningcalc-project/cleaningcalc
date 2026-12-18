import { json, getSession, rateLimit } from "../_lib/auth.js";
const ALLOWED_ROLES = new Set(["owner", "administrator", "manager", "executor"]);
export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  if (!(await rateLimit(env.DB, request, "team-members-ip", 60, 3600)) ||
      !(await rateLimit(env.DB, request, "team-members-account", 60, 3600, user.email))) {
    return json({ error: "too_many_requests" }, 429);
  }
  const companyId = new URL(request.url).searchParams.get("companyId");
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);
  const access = await env.DB.prepare(
    `SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1`
  ).bind(companyId, user.id).first();
  if (!access || !["owner", "administrator"].includes(access.role)) return json({ error: "forbidden" }, 403);
  const [membersResult, invitationsResult] = await Promise.all([
    env.DB.prepare(
      `SELECT u.id AS userId, u.full_name AS fullName, u.email, m.role, m.created_at AS joinedAt
         FROM company_memberships m JOIN users u ON u.id = m.user_id
        WHERE m.company_id = ? AND m.is_active = 1
          AND EXISTS (
            SELECT 1 FROM company_memberships actor_m
             WHERE actor_m.company_id = m.company_id AND actor_m.user_id = ?
               AND actor_m.is_active = 1
               AND actor_m.role IN ('owner', 'administrator')
          )
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'administrator' THEN 1 WHEN 'manager' THEN 2 ELSE 3 END,
                 u.email COLLATE NOCASE`
    ).bind(companyId, user.id).all(),
    env.DB.prepare(
      `SELECT id, email, role, created_at AS invitedAt, expires_at AS expiresAt
         FROM invitations
        WHERE company_id = ? AND accepted_at IS NULL AND expires_at > unixepoch()
          AND EXISTS (
            SELECT 1 FROM company_memberships actor_m
             WHERE actor_m.company_id = invitations.company_id AND actor_m.user_id = ?
               AND actor_m.is_active = 1
               AND actor_m.role IN ('owner', 'administrator')
          )
        ORDER BY created_at DESC`
    ).bind(companyId, user.id).all(),
  ]);
  return json({
    members: (membersResult.results || []).filter(member => ALLOWED_ROLES.has(member.role)),
    invitations: (invitationsResult.results || []).filter(invite => ALLOWED_ROLES.has(invite.role)),
  });
}