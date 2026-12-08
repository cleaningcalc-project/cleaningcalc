import { json, sameOrigin, readJson, getSession, sha256 } from "../_lib/auth.js";

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readJson(request);
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (token.length < 20 || token.length > 200) {
    return json({ error: "invitation_invalid_or_expired" }, 400);
  }

  const tokenHash = await sha256(token);
  const invitation = await env.DB.prepare(
    `SELECT id, company_id, role, accepted_at FROM invitations
      WHERE token_hash = ? AND email = ? COLLATE NOCASE
        AND (
          (accepted_at IS NULL AND expires_at > unixepoch())
          OR (
            accepted_at IS NOT NULL AND EXISTS (
              SELECT 1 FROM company_memberships m
               WHERE m.company_id = invitations.company_id
                 AND m.user_id = ? AND m.is_active = 1
            )
          )
        )
      LIMIT 1`
  ).bind(tokenHash, user.email, user.id).first();

  if (!invitation) return json({ error: "invitation_invalid_or_expired" }, 400);

  // Email verification may already have activated this membership and accepted
  // the invitation atomically. Make a subsequent login/refresh idempotent.
  if (invitation.accepted_at !== null && invitation.accepted_at !== undefined) {
    return json({ ok: true, message: "Вы уже присоединились к компании." });
  }

  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO company_memberships (company_id, user_id, role, is_active)
       SELECT company_id, ?, role, 1
         FROM invitations
        WHERE id = ? AND accepted_at IS NULL AND expires_at > unixepoch()
       ON CONFLICT(company_id, user_id) DO UPDATE SET
         role = excluded.role, is_active = 1
       -- A pending invitation must never overwrite the role of an active member.
       WHERE company_memberships.is_active = 0`
    ).bind(user.id, invitation.id),
    env.DB.prepare(
      `UPDATE invitations
          SET accepted_at = unixepoch()
        WHERE id = ? AND accepted_at IS NULL AND expires_at > unixepoch()
          AND EXISTS (
            SELECT 1 FROM company_memberships
             WHERE company_id = invitations.company_id AND user_id = ? AND is_active = 1
          )`
    ).bind(invitation.id, user.id),
  ]);

  if (Number(results?.[1]?.meta?.changes || 0) !== 1) {
    return json({ error: "invitation_invalid_or_expired" }, 400);
  }

  return json({ ok: true, message: "Вы присоединились к компании." });
}
