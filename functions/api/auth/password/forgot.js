import { json, readJson, requireSameOrigin, cleanText } from "../../../_lib/http.js";
import { enforceRateLimit, newSessionToken, sha256 } from "../../../_lib/auth.js";
import { sendEmail, appBaseUrl, emailShell } from "../../../_lib/email.js";
import { createDataAccess } from "../../../_lib/data-access.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "Database is not configured" }, 503);
  if (!requireSameOrigin(request)) return json({ error: "Invalid request origin" }, 403);
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL) {
    return json({ error: "Email delivery is not configured. Set RESEND_API_KEY and RESEND_FROM_EMAIL." }, 503);
  }
  try {
    if (!await enforceRateLimit(request, env, "password_reset_request", 5)) {
      return json({ error: "Too many attempts. Try again later." }, 429);
    }
    const body = await readJson(request);
    const data=createDataAccess(env.DB);
    const email = cleanText(body.email, 254).toLowerCase();
    if (!EMAIL_RE.test(email)) return json({ error: "Enter a valid email address" }, 400);

    const baseUrl = appBaseUrl(request, env);
    const user = await data.fetchOne("SELECT id,email,full_name FROM users WHERE email=? COLLATE NOCASE AND status='active' LIMIT 1", [email]);

    // Keep the response identical whether or not an account exists.
    if (user) {
      const token = newSessionToken();
      const tokenHash = await sha256(token);
      const resetId = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      await data.executeBatch([
        {sql:"UPDATE password_reset_tokens SET used_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id=? AND used_at IS NULL",params:[user.id]},
        {sql:"INSERT INTO password_reset_tokens (id,user_id,token_hash,expires_at) VALUES (?,?,?,?)",params:[resetId,user.id,tokenHash,expiresAt]}
      ]);
      const resetUrl = baseUrl + "/?passwordResetToken=" + encodeURIComponent(token) + "#account";
      const html = emailShell("Сброс пароля", "<p>Здравствуйте.</p>" +
        "<p>Чтобы задать новый пароль для КлинингКальк, перейдите по ссылке:</p>" +
        '<p><a href="' + resetUrl + '" style="display:inline-block;padding:12px 18px;background:#1f5eff;color:#fff;text-decoration:none;border-radius:8px">Задать новый пароль</a></p>' +
        "<p>Ссылка действует 30 минут и может быть использована один раз. Если вы не запрашивали сброс, просто проигнорируйте это письмо.</p>");
      try {
        await sendEmail(env, {
          to: user.email,
          subject: "Сброс пароля — КлинингКальк",
          html,
          text: "Чтобы задать новый пароль, откройте ссылку (действует 30 минут): " + resetUrl + "\nЕсли вы не запрашивали сброс, проигнорируйте письмо."
        });
      } catch (deliveryError) {
        // Do not reveal whether the email address belongs to an account.
        console.error("Password reset email delivery failed", String(deliveryError?.message || deliveryError));
      }
    }
    return json({ ok: true, message: "Если аккаунт с таким адресом существует, письмо со ссылкой для сброса пароля отправлено." });
  } catch (error) {
    return json({ error: "Unable to send password reset email" }, 502);
  }
}
