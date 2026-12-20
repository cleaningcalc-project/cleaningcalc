import { json, getSession } from "../_lib/auth.js";

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId") || "";
  const orderId = url.searchParams.get("orderId") || "";
  if (!companyId || companyId.length > 64 || !orderId || orderId.length > 64) {
    return json({ error: "order_id_required" }, 400);
  }
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1"
  ).bind(companyId, user.id).first();
  if (!member || !["owner", "administrator", "manager", "executor"].includes(member.role)) return json({ error: "forbidden" }, 403);
  const order = await env.DB.prepare(
    `SELECT o.assigned_to AS assignedTo FROM orders o
      WHERE o.id = ? AND o.company_id = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = o.company_id AND actor_m.user_id = ?
             AND actor_m.is_active = 1 AND actor_m.role = ?
        )`
  ).bind(orderId, companyId, user.id, member.role).first();
  if (!order) return json({ error: "order_not_found" }, 404);
  if (member.role === "executor" && order.assignedTo !== user.id) return json({ error: "forbidden" }, 403);
  const executor = member.role === "executor";
  const executorHistoryGuard = executor
    ? " AND EXISTS (SELECT 1 FROM orders current_order WHERE current_order.id = e.order_id AND current_order.company_id = e.company_id AND current_order.assigned_to = ?)"
    : "";
  const result = await env.DB.prepare(
    `SELECT e.id, e.event_type AS eventType, e.old_value AS oldValue,
            e.new_value AS newValue, e.created_at AS createdAt,
            u.full_name AS actorName,
            CASE WHEN ? = 1 THEN NULL ELSE u.email END AS actorEmail,
            CASE WHEN ? = 1 AND e.event_type = 'assigned'
                 THEN COALESCE(old_u.full_name, CASE WHEN e.old_value IS NULL THEN NULL ELSE 'Сотрудник' END)
                 ELSE COALESCE(old_u.full_name, old_u.email, e.old_value) END AS oldLabel,
            CASE WHEN ? = 1 AND e.event_type = 'assigned'
                 THEN COALESCE(new_u.full_name, CASE WHEN e.new_value IS NULL THEN NULL ELSE 'Сотрудник' END)
                 ELSE COALESCE(new_u.full_name, new_u.email, e.new_value) END AS newLabel
       FROM order_events e
       LEFT JOIN company_memberships m ON m.company_id = e.company_id AND m.user_id = e.actor_id
       LEFT JOIN users u ON u.id = m.user_id
       LEFT JOIN company_memberships old_m ON old_m.company_id = e.company_id AND old_m.user_id = e.old_value
       LEFT JOIN users old_u ON old_u.id = old_m.user_id
       LEFT JOIN company_memberships new_m ON new_m.company_id = e.company_id AND new_m.user_id = e.new_value
       LEFT JOIN users new_u ON new_u.id = new_m.user_id
      WHERE e.company_id = ? AND e.order_id = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = e.company_id AND actor_m.user_id = ?
             AND actor_m.is_active = 1 AND actor_m.role = ?
        )${executorHistoryGuard}
      ORDER BY e.created_at DESC, e.rowid DESC
      LIMIT 100`
  ).bind(...(executor ? [1, 1, 1, companyId, orderId, user.id, member.role, user.id] : [0, 0, 0, companyId, orderId, user.id, member.role])).all();
  return json({ events: result.results || [] });
}
