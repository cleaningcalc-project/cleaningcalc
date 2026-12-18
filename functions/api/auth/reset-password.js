import {
  json, sameOrigin, readJson, sha256, hashPassword, configuredPasswordIterations, rateLimit
} from "../_lib/auth.js";

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  if (!(await rateLimit(env.DB, request, "password-reset-complete", 5, 900))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const body = await readJson(request);
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (token.length < 20 || token.length > 200) {
    return json({ error: "reset_link_invalid_or_expired" }, 400);
  }
  if (password.length < 12 || password.length > 128) {
    return json({ error: "password_must_be_12_to_128_characters" }, 400);
  }

  const tokenHash = await sha256(token);
  const passwordHash = await hashPassword(password, configuredPasswordIterations(env));
  const result = await env.DB.batch([
    env.DB.prepare(
      `UPDATE users SET password_hash = ?, updated_at = unixepoch()
        WHERE id = (
          SELECT user_id FROM password_reset_tokens
           WHERE token_hash = ? AND used_at IS NULL AND expires_at > unixepoch()
           LIMIT 1
        )`
    ).bind(passwordHash, tokenHash),
    env.DB.prepare(
      `UPDATE password_reset_tokens SET used_at = unixepoch()
        WHERE token_hash = ? AND used_at IS NULL AND expires_at > unixepoch()
          AND EXISTS (
            SELECT 1 FROM users
             WHERE users.id = password_reset_tokens.user_id
               AND users.password_hash = ?
          )`
    ).bind(tokenHash, passwordHash),
    env.DB.prepare(
      `UPDATE sessions SET revoked_at = unixepoch()
        WHERE user_id = (
          SELECT user_id FROM password_reset_tokens
           WHERE token_hash = ? AND used_at IS NOT NULL
             AND expires_at > unixepoch()
           LIMIT 1
        ) AND revoked_at IS NULL
          AND EXISTS (
            SELECT 1 FROM users
             WHERE users.id = sessions.user_id
               AND users.password_hash = ?
          )`
    ).bind(tokenHash, passwordHash),
    env.DB.prepare(
      `UPDATE password_reset_tokens SET used_at = unixepoch()
        WHERE user_id = (
          SELECT user_id FROM password_reset_tokens
           WHERE token_hash = ? AND used_at IS NOT NULL
             AND expires_at > unixepoch()
           LIMIT 1
        ) AND used_at IS NULL
          AND EXISTS (
            SELECT 1 FROM users
             WHERE users.id = password_reset_tokens.user_id
               AND users.password_hash = ?
          )`
    ).bind(tokenHash, passwordHash),
  ]);

  const changed = Number(result?.[0]?.meta?.changes || 0);
  if (changed !== 1) return json({ error: "reset_link_invalid_or_expired" }, 400);
  return json({ ok: true, message: "Пароль изменён. Теперь войдите с новым паролем." });
}
