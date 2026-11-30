import { json, sameOrigin, readJson, sha256, createSession, sessionCookie } from "../_lib/auth.js";

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);

  const body = await readJson(request);
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (token.length < 20 || token.length > 200) return json({ error: "invalid_token" }, 400);

  const tokenHash = await sha256(token);
  const record = await env.DB.prepare(
    `SELECT user_id, invitation_id FROM email_verification_tokens
      WHERE token_hash = ? AND used_at IS NULL AND expires_at > unixepoch()
      LIMIT 1`
  ).bind(tokenHash).first();

  if (!record) return json({ error: "verification_link_invalid_or_expired" }, 400);

  await env.DB.batch([
    env.DB.prepare(
      "UPDATE users SET email_verified_at = unixepoch(), updated_at = unixepoch() WHERE id = ? AND email_verified_at IS NULL"
    ).bind(record.user_id),
    env.DB.prepare(
      "UPDATE email_verification_tokens SET used_at = unixepoch() WHERE token_hash = ? AND used_at IS NULL"
    ).bind(tokenHash),
    env.DB.prepare(
      "UPDATE email_verification_tokens SET used_at = unixepoch() WHERE user_id = ? AND used_at IS NULL"
    ).bind(record.user_id),
    ...(record.invitation_id ? [
      env.DB.prepare(
        `UPDATE company_memberships
            SET is_active = 1
          WHERE user_id = ?
            AND company_id = (
              SELECT company_id FROM invitations
               WHERE id = ? AND accepted_at IS NULL AND expires_at > unixepoch()
            )`
      ).bind(record.user_id, record.invitation_id),
      env.DB.prepare(
        "UPDATE invitations SET accepted_at = unixepoch() WHERE id = ? AND accepted_at IS NULL"
      ).bind(record.invitation_id),
    ] : []),
  ]);

  const tokenForSession = await createSession(env.DB, record.user_id);
  return json(
    { ok: true, message: "Электронная почта подтверждена." },
    200,
    { "set-cookie": sessionCookie(tokenForSession) }
  );
}
