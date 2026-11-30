import {
  json, sameOrigin, readJson, hashPassword, randomToken, sha256, rateLimit
} from "../_lib/auth.js";

function validEmail(value) {
  return typeof value === "string" &&
    value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

async function sendVerification(env, email, companyName, token, origin) {
  const link = `${origin}/auth.html?verify_email=${encodeURIComponent(token)}`;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "authorization": `Bearer ${env.RESEND_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: [email],
      subject: "Подтвердите адрес электронной почты — КлинингКальк",
      html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172b27">
        <h2>Добро пожаловать в КлинингКальк</h2>
        <p>Вы зарегистрировали компанию «${escapeHtml(companyName)}».</p>
        <p>Чтобы подтвердить адрес электронной почты, перейдите по ссылке:</p>
        <p><a href="${link}">Подтвердить электронную почту</a></p>
        <p>Ссылка действует 30 минут. Если вы не регистрировались, просто проигнорируйте письмо.</p>
      </div>`,
    }),
  });
  return response.ok;
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) {
    return json({ error: "email_service_not_configured" }, 503);
  }
  if (!(await rateLimit(env.DB, request, "register", 5, 3600))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);

  const email = String(body.email || "").trim().toLowerCase();
  const fullName = String(body.fullName || "").trim();
  const companyName = String(body.companyName || "").trim();
  const city = String(body.city || "").trim();
  const phone = String(body.phone || "").trim();
  const password = typeof body.password === "string" ? body.password : "";

  if (!validEmail(email)) return json({ error: "invalid_email" }, 400);
  if (!fullName || fullName.length > 100) return json({ error: "invalid_name" }, 400);
  if (!companyName || companyName.length > 120) return json({ error: "invalid_company" }, 400);
  if (city.length > 80 || phone.length > 40) return json({ error: "invalid_profile" }, 400);
  if (password.length < 12 || password.length > 128) {
    return json({ error: "password_must_be_12_to_128_characters" }, 400);
  }

  const userId = crypto.randomUUID();
  const companyId = crypto.randomUUID();
  const rawToken = randomToken();
  const tokenHash = await sha256(rawToken);
  const passwordHash = await hashPassword(password);
  const expiresAt = Math.floor(Date.now() / 1000) + 1800;

  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users (id, email, password_hash, full_name) VALUES (?, ?, ?, ?)"
      ).bind(userId, email, passwordHash, fullName),
      env.DB.prepare(
        "INSERT INTO companies (id, name, city, phone) VALUES (?, ?, ?, ?)"
      ).bind(companyId, companyName, city || null, phone || null),
      env.DB.prepare(
        "INSERT INTO company_memberships (company_id, user_id, role) VALUES (?, ?, 'owner')"
      ).bind(companyId, userId),
      env.DB.prepare(
        "INSERT INTO company_settings (company_id) VALUES (?)"
      ).bind(companyId),
      env.DB.prepare(
        "INSERT INTO email_verification_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)"
      ).bind(tokenHash, userId, expiresAt),
    ]);
  } catch {
    return json({ error: "registration_could_not_be_completed" }, 409);
  }

  const origin = env.APP_ORIGIN || new URL(request.url).origin;
  let emailSent = false;
  try {
    emailSent = await sendVerification(env, email, companyName, rawToken, origin);
  } catch {
    emailSent = false;
  }

  if (!emailSent) {
    return json({
      ok: true,
      verificationEmailSent: false,
      message: "Аккаунт создан. Не удалось отправить письмо; запросите повторную отправку подтверждения.",
    }, 202);
  }

  return json({
    ok: true,
    verificationEmailSent: true,
    message: "Проверьте почту и подтвердите адрес, чтобы войти в кабинет.",
  }, 202);
}
