import { json, sameOrigin, readJson, getSession, rateLimit } from "../_lib/auth.js";

const ROLES = new Set(["administrator", "manager", "executor"]);

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  if (!(await rateLimit(env.DB, request, "team-manage", 60, 3600)) ||
      !(await rateLimit(env.DB, request, "team-manage-account", 60, 3600, user.email))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  const action = String(body.action || "");
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);

  const actor = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!actor || !["owner", "administrator"].includes(actor.role)) return json({ error: "forbidden" }, 403);

  if (action === "change_role" || action === "deactivate_member") {
    const targetUserId = String(body.userId || "");
    if (!targetUserId || targetUserId.length > 64 || targetUserId === user.id) {
      return json({ error: "invalid_member" }, 400);
    }
    const target = await env.DB.prepare(
      "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
    ).bind(companyId, targetUserId).first();
    if (!target || !ROLES.has(target.role)) return json({ error: "member_not_found" }, 404);
    if (actor.role === "administrator" && !["manager", "executor"].includes(target.role)) {
      return json({ error: "forbidden" }, 403);
    }

    if (action === "change_role") {
      const role = String(body.role || "");
      if (!ROLES.has(role)) return json({ error: "invalid_role" }, 400);
      if (actor.role === "administrator" && !["manager", "executor"].includes(role)) {
        return json({ error: "forbidden" }, 403);
      }
      const statements = [];
      if (target.role === "executor" && role !== "executor") {
        // Keep active work visible and unassigned when a worker loses executor access.
        // Preserve the reassignment and status changes in the immutable order history.
        statements.push(env.DB.prepare(
          `INSERT INTO order_events (id, company_id, order_id, actor_id, event_type, old_value, new_value)
           SELECT lower(hex(randomblob(16))), company_id, id, ?, 'assigned', assigned_to, NULL
             FROM orders
            WHERE company_id = ? AND assigned_to = ? AND status IN ('assigned', 'in_progress')
              AND EXISTS (SELECT 1 FROM company_memberships m
                           WHERE m.company_id = orders.company_id
                             AND m.user_id = orders.assigned_to AND m.is_active = 1 AND m.role = 'executor')
              AND EXISTS (SELECT 1 FROM company_memberships actor_m
                           WHERE actor_m.company_id = ? AND actor_m.user_id = ?
                             AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator'))`
        ).bind(user.id, companyId, targetUserId, companyId, user.id));
        statements.push(env.DB.prepare(
          `INSERT INTO order_events (id, company_id, order_id, actor_id, event_type, old_value, new_value)
           SELECT lower(hex(randomblob(16))), company_id, id, ?, 'status_changed', status, 'new'
             FROM orders
            WHERE company_id = ? AND assigned_to = ? AND status IN ('assigned', 'in_progress')
              AND EXISTS (SELECT 1 FROM company_memberships m
                           WHERE m.company_id = orders.company_id
                             AND m.user_id = orders.assigned_to AND m.is_active = 1 AND m.role = 'executor')
              AND EXISTS (SELECT 1 FROM company_memberships actor_m
                           WHERE actor_m.company_id = ? AND actor_m.user_id = ?
                             AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator'))`
        ).bind(user.id, companyId, targetUserId, companyId, user.id));
        statements.push(env.DB.prepare(
          `UPDATE orders SET assigned_to = NULL, status = 'new', updated_at = unixepoch()
            WHERE company_id = ? AND assigned_to = ? AND status IN ('assigned', 'in_progress')
              AND EXISTS (SELECT 1 FROM company_memberships m
                           WHERE m.company_id = orders.company_id
                             AND m.user_id = orders.assigned_to AND m.is_active = 1 AND m.role = 'executor')
              AND EXISTS (SELECT 1 FROM company_memberships actor_m
                            WHERE actor_m.company_id = ? AND actor_m.user_id = ?
                              AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator'))`
        ).bind(companyId, targetUserId, companyId, user.id));
      }
      statements.push(env.DB.prepare(
        `UPDATE company_memberships SET role = ? WHERE company_id = ? AND user_id = ? AND is_active = 1 AND role = ?
          AND EXISTS (SELECT 1 FROM company_memberships actor_m
                           WHERE actor_m.company_id = ? AND actor_m.user_id = ?
                             AND actor_m.is_active = 1
                             AND (actor_m.role = 'owner' OR
                                  (actor_m.role = 'administrator'
                                   AND company_memberships.role IN ('manager', 'executor')
                                   AND ? != 'administrator'))
          )`
      ).bind(role, companyId, targetUserId, target.role, companyId, user.id, role));
      const results = await env.DB.batch(statements);
      const result = results?.[results.length - 1];
      if (Number(result?.meta?.changes || 0) !== 1) return json({ error: "member_not_found" }, 404);
      return json({ ok: true, message: "Роль сотрудника обновлена." });
    }

    const statements = [];
    if (target.role === "executor") {
      // Return the executor's active work to the manager queue before deactivation.
      statements.push(env.DB.prepare(
        `INSERT INTO order_events (id, company_id, order_id, actor_id, event_type, old_value, new_value)
         SELECT lower(hex(randomblob(16))), company_id, id, ?, 'assigned', assigned_to, NULL
           FROM orders
          WHERE company_id = ? AND assigned_to = ? AND status IN ('assigned', 'in_progress')
              AND EXISTS (SELECT 1 FROM company_memberships m
                           WHERE m.company_id = orders.company_id
                             AND m.user_id = orders.assigned_to AND m.is_active = 1 AND m.role = 'executor')
              AND EXISTS (SELECT 1 FROM company_memberships actor_m
                            WHERE actor_m.company_id = ? AND actor_m.user_id = ?
                              AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator'))`
      ).bind(user.id, companyId, targetUserId, companyId, user.id));
      statements.push(env.DB.prepare(
        `INSERT INTO order_events (id, company_id, order_id, actor_id, event_type, old_value, new_value)
         SELECT lower(hex(randomblob(16))), company_id, id, ?, 'status_changed', status, 'new'
           FROM orders
          WHERE company_id = ? AND assigned_to = ? AND status IN ('assigned', 'in_progress')
              AND EXISTS (SELECT 1 FROM company_memberships m
                           WHERE m.company_id = orders.company_id
                             AND m.user_id = orders.assigned_to AND m.is_active = 1 AND m.role = 'executor')
              AND EXISTS (SELECT 1 FROM company_memberships actor_m
                            WHERE actor_m.company_id = ? AND actor_m.user_id = ?
                              AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator'))`
      ).bind(user.id, companyId, targetUserId, companyId, user.id));
      statements.push(env.DB.prepare(
        `UPDATE orders SET assigned_to = NULL, status = 'new', updated_at = unixepoch()
          WHERE company_id = ? AND assigned_to = ? AND status IN ('assigned', 'in_progress')
              AND EXISTS (SELECT 1 FROM company_memberships m
                           WHERE m.company_id = orders.company_id
                             AND m.user_id = orders.assigned_to AND m.is_active = 1 AND m.role = 'executor')
              AND EXISTS (SELECT 1 FROM company_memberships actor_m
                            WHERE actor_m.company_id = ? AND actor_m.user_id = ?
                              AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator'))`
      ).bind(companyId, targetUserId, companyId, user.id));
    }
    statements.push(env.DB.prepare(
      `UPDATE company_memberships SET is_active = 0 WHERE company_id = ? AND user_id = ? AND is_active = 1 AND role = ?
          AND EXISTS (SELECT 1 FROM company_memberships actor_m
                           WHERE actor_m.company_id = ? AND actor_m.user_id = ?
                             AND actor_m.is_active = 1
                             AND (actor_m.role = 'owner' OR
                                  (actor_m.role = 'administrator' AND company_memberships.role IN ('manager', 'executor'))))`
    ).bind(companyId, targetUserId, target.role, companyId, user.id));
    const results = await env.DB.batch(statements);
    const result = results?.[results.length - 1];
    if (Number(result?.meta?.changes || 0) !== 1) return json({ error: "member_not_found" }, 404);
    return json({ ok: true, message: "Доступ сотрудника к компании отключён." });
  }

  if (action === "cancel_invitation") {
    const invitationId = String(body.invitationId || "");
    if (!invitationId || invitationId.length > 64) return json({ error: "invalid_invitation" }, 400);
    const invitation = await env.DB.prepare(
      "SELECT role FROM invitations WHERE id = ? AND company_id = ? AND accepted_at IS NULL AND expires_at > unixepoch() LIMIT 1"
    ).bind(invitationId, companyId).first();
    if (!invitation) return json({ error: "invitation_not_found" }, 404);
    if (actor.role === "administrator" && invitation.role === "administrator") {
      return json({ error: "forbidden" }, 403);
    }
    // Remove an unverified, invitation-only account before deleting its
    // invitation. Otherwise the email remains reserved by a stranded user row.
    // The active-membership guard protects users who have already joined another company.
    const results = await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM users
          WHERE email_verified_at IS NULL
            AND id IN (
              SELECT t.user_id
                FROM email_verification_tokens t
                JOIN invitations i ON i.id = t.invitation_id
               WHERE i.id = ? AND i.company_id = ? AND i.accepted_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM company_memberships m
               WHERE m.user_id = users.id AND m.is_active = 1
            )
            AND EXISTS (SELECT 1 FROM company_memberships actor_m
                           WHERE actor_m.company_id = ? AND actor_m.user_id = ?
                             AND actor_m.is_active = 1
                             AND (actor_m.role = 'owner' OR
                                  (actor_m.role = 'administrator' AND EXISTS (
                                    SELECT 1 FROM invitations allowed_i
                                     WHERE allowed_i.id = ? AND allowed_i.company_id = ?
                                       AND allowed_i.role != 'administrator'
                                  ))))`
      ).bind(invitationId, companyId, companyId, invitationId, companyId, user.id),
      env.DB.prepare(
        `DELETE FROM invitations WHERE id = ? AND company_id = ? AND accepted_at IS NULL
          AND EXISTS (SELECT 1 FROM company_memberships actor_m
                           WHERE actor_m.company_id = ? AND actor_m.user_id = ?
                             AND actor_m.is_active = 1
                             AND (actor_m.role = 'owner' OR
                                  (actor_m.role = 'administrator' AND invitations.role != 'administrator')))`
      ).bind(invitationId, companyId, companyId, user.id),
    ]);
    if (Number(results?.[1]?.meta?.changes || 0) !== 1) {
      return json({ error: "invitation_not_found" }, 404);
    }
    return json({ ok: true, message: "Приглашение отменено." });
  }

  return json({ error: "invalid_action" }, 400);
}
