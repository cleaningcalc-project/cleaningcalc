import { json, sameOrigin, readJson, randomToken, sha256, rateLimit } from "../_lib/auth.js";
import { getEmailOrigin } from "../_lib/email.js";

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) {
    return json({ error: "email_service_not_configured" }, 503);
  }
  const origin = getEmailOrigin(request, env);
  if (!origin) return json({ error: "email_origin_not_configured" }, 503);
  if (!(await rateLimit(env.DB, request, "password-reset-request", 3, 3600))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const body = await readJson(request);
  const email = String(body?.email || "").trim().toLowerCase();
  if (!email || email.length > 254) return json({ error: "invalid_email" }, 400);
  if (!(await rateLimit(env.DB, request, "password-reset-account", 3, 3600, email))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const user = await env.DB.prepare(
    "SELECT id, email FROM users WHERE email = ? AND email_verified_at IS NOT NULL LIMIT 1"
  ).bind(email).first();

  // Keep the response identical whether the account exists or not.
  if (user) {
    const rawToken = randomToken();
    const tokenHash = await sha256(rawToken);
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE password_reset_tokens SET used_at = unixepoch() WHERE user_id = ? AND used_at IS NULL"
      ).bind(user.id),
      env.DB.prepare(
        "INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)"
      ).bind(tokenHash, user.id, expiresAt),
    ]);

    const link = `${origin}/auth.html?reset_password=${encodeURIComponent(rawToken)}`;
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
      // Bound provider latency; failed/aborted delivery invalidates the one-time token.
      signal: AbortSignal.timeout(10000),
        headers: {
          "authorization": `Bearer ${env.RESEND_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: env.EMAIL_FROM,
          to: [user.email],
          subject: "Восстановление пароля — КлинингКальк",
          html: `<p>Для смены пароля перейдите по ссылке:</p><p><a href="${link}">Создать новый пароль</a></p><p>Ссылка действует 30 минут. Если вы не запрашивали восстановление, проигнорируйте письмо.</p>`,
        }),
      });
      if (!response.ok) {
        await env.DB.prepare(
          "UPDATE password_reset_tokens SET used_at = unixepoch() WHERE token_hash = ? AND used_at IS NULL"
        ).bind(tokenHash).run();
      }
    } catch {
      await env.DB.prepare(
        "UPDATE password_reset_tokens SET used_at = unixepoch() WHERE token_hash = ? AND used_at IS NULL"
      ).bind(tokenHash).run();
    }
  }

  return json({
    ok: true,
    message: "Если аккаунт с таким адресом существует, письмо для восстановления будет отправлено.",
  }, 202);
}
