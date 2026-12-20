import { json, sameOrigin, readJson, sha256, createSession, sessionCookie, rateLimit } from "../_lib/auth.js";

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  if (!(await rateLimit(env.DB, request, "email-verification", 30, 900))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const body = await readJson(request);
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (token.length < 20 || token.length > 200) return json({ error: "invalid_token" }, 400);

  const tokenHash = await sha256(token);
  const record = await env.DB.prepare(
    `SELECT user_id, invitation_id FROM email_verification_tokens
      WHERE token_hash = ? AND used_at IS NULL AND expires_at > unixepoch()
        AND (
          invitation_id IS NULL OR EXISTS (
            SELECT 1 FROM invitations i
             WHERE i.id = email_verification_tokens.invitation_id
               AND i.accepted_at IS NULL
               AND i.expires_at > unixepoch()
          )
        )
      LIMIT 1`
  ).bind(tokenHash).first();

  if (!record) return json({ error: "verification_link_invalid_or_expired" }, 400);

  const statements = [
    env.DB.prepare(
      `UPDATE users
          SET email_verified_at = unixepoch(), updated_at = unixepoch()
        WHERE id = ? AND email_verified_at IS NULL
          AND EXISTS (
            SELECT 1 FROM email_verification_tokens v
             WHERE v.user_id = users.id AND v.token_hash = ? AND v.invitation_id IS ?
               AND v.used_at IS NULL AND v.expires_at > unixepoch()
          )
          AND (
            ? IS NULL OR EXISTS (
              SELECT 1
                FROM invitations i
                JOIN company_memberships m
                  ON m.company_id = i.company_id AND m.user_id = users.id
               WHERE i.id = ? AND i.accepted_at IS NULL
                 AND i.expires_at > unixepoch() AND m.is_active = 0
            )
          )`
    ).bind(record.user_id, tokenHash, record.invitation_id, record.invitation_id, record.invitation_id),
  ];

  if (record.invitation_id) {
    statements.push(
      env.DB.prepare(
        `UPDATE company_memberships
            SET is_active = 1
          WHERE user_id = ? AND is_active = 0
            AND company_id = (
              SELECT company_id FROM invitations
               WHERE id = ? AND accepted_at IS NULL AND expires_at > unixepoch()
            )
            AND EXISTS (
              SELECT 1 FROM users
               WHERE id = ? AND email_verified_at IS NOT NULL
            )`
      ).bind(record.user_id, record.invitation_id, record.user_id),
      env.DB.prepare(
        `UPDATE invitations
            SET accepted_at = unixepoch()
          WHERE id = ? AND accepted_at IS NULL AND expires_at > unixepoch()
            AND EXISTS (
              SELECT 1 FROM company_memberships
               WHERE user_id = ? AND company_id = invitations.company_id AND is_active = 1
            )`
      ).bind(record.invitation_id, record.user_id),
      env.DB.prepare(
        `UPDATE email_verification_tokens SET used_at = unixepoch()
          WHERE token_hash = ? AND used_at IS NULL
            AND EXISTS (
              SELECT 1 FROM invitations
               WHERE id = ? AND accepted_at IS NOT NULL
            )`
      ).bind(tokenHash, record.invitation_id),
      env.DB.prepare(
        `UPDATE email_verification_tokens SET used_at = unixepoch()
          WHERE user_id = ? AND used_at IS NULL
            AND EXISTS (SELECT 1 FROM users WHERE id=email_verification_tokens.user_id AND email_verified_at IS NOT NULL)`
      ).bind(record.user_id)
    );
  } else {
    statements.push(
      env.DB.prepare(
        `UPDATE email_verification_tokens SET used_at = unixepoch()
          WHERE user_id = ? AND used_at IS NULL
            AND EXISTS (SELECT 1 FROM users WHERE id=email_verification_tokens.user_id AND email_verified_at IS NOT NULL)`
      ).bind(record.user_id)
    );
  }

  const batchResults = await env.DB.batch(statements);
  const userVerified = Number(batchResults?.[0]?.meta?.changes || 0) === 1;
  const invitationAccepted = !record.invitation_id ||
    Number(batchResults?.[2]?.meta?.changes || 0) === 1;

  if (!userVerified || !invitationAccepted) {
    return json({
      error: record.invitation_id
        ? "invitation_invalid_or_expired"
        : "verification_link_invalid_or_expired"
    }, 400);
  }

  const tokenForSession = await createSession(env.DB, record.user_id);
  return json(
    { ok: true, message: "Электронная почта подтверждена." },
    200,
    { "set-cookie": sessionCookie(tokenForSession) }
  );
}
