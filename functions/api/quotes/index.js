import { json, getSession } from "../_lib/auth.js";

const MANAGERS = new Set(["owner", "administrator", "manager"]);

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId") || "";
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member || !MANAGERS.has(member.role)) return json({ error: "forbidden" }, 403);

  const rows = await env.DB.prepare(
    `SELECT q.id, q.calculation_id AS calculationId, q.created_at AS createdAt,
            q.expires_at AS expiresAt, q.revoked_at AS revokedAt,
            c.total_amount AS totalAmount, c.client_name_snapshot AS clientName,
            c.client_phone_snapshot AS clientPhone, c.client_city_snapshot AS clientCity
       FROM public_quote_links q
       JOIN calculations c ON c.id = q.calculation_id AND c.company_id = q.company_id
      WHERE q.company_id = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_membership
           WHERE actor_membership.company_id = q.company_id
             AND actor_membership.user_id = ? AND actor_membership.is_active = 1
             AND actor_membership.role = ?
        )
      ORDER BY q.created_at DESC
      LIMIT 100`
  ).bind(companyId, user.id, member.role).all();
  return json({ links: rows.results || [] });
}
