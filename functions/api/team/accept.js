import { json, sameOrigin, readJson, getSession, sha256, rateLimit } from "../_lib/auth.js";
import { checkInvitationAcceptanceEntitlement } from "../_lib/entitlements.js";

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  if (!(await rateLimit(env.DB, request, "team-accept-ip", 30, 900))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  // A per-account bucket also protects against attempts distributed across IPs.
  if (!(await rateLimit(env.DB, request, "team-accept-account", 15, 900, user.email))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const body = await readJson(request);
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (token.length < 20 || token.length > 200) {
    return json({ error: "invitation_invalid_or_expired" }, 400);
  }

  const tokenHash = await sha256(token);
  const invitation = await env.DB.prepare(
    `SELECT id, company_id, role FROM invitations
      WHERE token_hash = ? AND email = ? COLLATE NOCASE
        AND accepted_at IS NULL AND expires_at > unixepoch()
      LIMIT 1`
  ).bind(tokenHash, user.email).first();

  if (!invitation) return json({ error: "invitation_invalid_or_expired" }, 400);

  const seatEntitlement = await checkInvitationAcceptanceEntitlement(env.DB, invitation.company_id);
  if (!seatEntitlement.allowed) {
    const status = seatEntitlement.reason === "seat_limit_reached" ? 409 : 403;
    return json({ error: seatEntitlement.reason, ...(seatEntitlement.limit === undefined ? {} : { limit: seatEntitlement.limit }) }, status);
  }

  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO company_memberships (company_id, user_id, role, is_active)
       SELECT company_id, ?, role, 1
         FROM invitations
        WHERE id = ? AND token_hash = ? AND email = ? COLLATE NOCASE
          AND accepted_at IS NULL AND expires_at > unixepoch()
          AND (
            NOT EXISTS (SELECT 1 FROM company_subscriptions WHERE company_id = invitations.company_id)
            OR EXISTS (
              SELECT 1
                FROM company_subscriptions s
                JOIN subscription_plans p ON p.id = s.plan_id
               WHERE s.company_id = invitations.company_id AND p.is_active = 1
                 AND (
                   (s.status = 'trialing' AND s.trial_ends_at > unixepoch())
                   OR (s.status = 'active' AND
                       (s.current_period_ends_at IS NULL OR s.current_period_ends_at > unixepoch()))
                   OR (s.status = 'past_due' AND s.current_period_ends_at > unixepoch())
                   OR (s.status = 'canceled' AND s.cancel_at_period_end = 1
                       AND s.current_period_ends_at > unixepoch())
                 )
            )
          )
          AND (
            NOT EXISTS (SELECT 1 FROM company_subscriptions WHERE company_id = invitations.company_id)
            OR (SELECT p.max_active_seats FROM company_subscriptions s
                  JOIN subscription_plans p ON p.id = s.plan_id
                 WHERE s.company_id = invitations.company_id) IS NULL
            OR (
              (SELECT COUNT(*) FROM company_memberships
                WHERE company_id = invitations.company_id AND is_active = 1) +
              (SELECT COUNT(*) FROM invitations pending
                WHERE pending.company_id = invitations.company_id
                  AND pending.id != invitations.id
                  AND pending.accepted_at IS NULL AND pending.expires_at > unixepoch())
            ) < (SELECT p.max_active_seats FROM company_subscriptions s
                   JOIN subscription_plans p ON p.id = s.plan_id
                  WHERE s.company_id = invitations.company_id)
          )
       ON CONFLICT(company_id, user_id) DO UPDATE SET
         role = excluded.role, is_active = 1
       -- A pending invitation must never overwrite the role of an active member.
       WHERE company_memberships.is_active = 0`
    ).bind(user.id, invitation.id, invitation.company_id),
    env.DB.prepare(
      `UPDATE invitations
          SET accepted_at = unixepoch()
        WHERE id = ? AND accepted_at IS NULL AND expires_at > unixepoch()
          AND changes() = 1
          AND EXISTS (
            SELECT 1 FROM company_memberships
             WHERE company_id = invitations.company_id AND user_id = ? AND is_active = 1
               AND role = invitations.role
          )`
    ).bind(invitation.id, user.id),
  ]);

  if (Number(results?.[0]?.meta?.changes || 0) !== 1 ||
      Number(results?.[1]?.meta?.changes || 0) !== 1) {
    return json({ error: "invitation_invalid_or_expired" }, 400);
  }

  return json({ ok: true, message: "Вы присоединились к компании." });
}
