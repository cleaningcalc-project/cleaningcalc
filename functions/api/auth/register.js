import {
  json, sameOrigin, readJson, hashPassword, configuredPasswordIterations, randomToken, sha256, rateLimit
} from "../_lib/auth.js";
import { getEmailOrigin } from "../_lib/email.js";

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

async function sendVerification(env, email, companyName, token, origin, isInvitation) {
  const link = `${origin}/auth.html?verify_email=${encodeURIComponent(token)}`;
  const intro = isInvitation
    ? `Вас пригласили присоединиться к компании «${escapeHtml(companyName)}» в КлинингКальк.`
    : `Вы зарегистрировали компанию «${escapeHtml(companyName)}».`;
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
      to: [email],
      subject: "Подтвердите адрес электронной почты — КлинингКальк",
      html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172b27">
        <h2>КлинингКальк</h2>
        <p>${intro}</p>
        <p>Чтобы подтвердить адрес электронной почты, перейдите по ссылке:</p>
        <p><a href="${link}">Подтвердить электронную почту</a></p>
        <p>Ссылка действует 30 минут. Если вы не регистрировались, просто проигнорируйте письмо.</p>
      </div>`,
    }),
  });
  if (!response.ok) {
    let providerError = null;
    try {
      const payload = await response.clone().json();
      providerError = {
        name: typeof payload.name === "string" ? payload.name.slice(0, 100) : null,
        message: typeof payload.message === "string" ? payload.message.slice(0, 300) : null,
      };
    } catch {
      providerError = { message: "Provider returned a non-JSON error response" };
    }
    console.error("[api/auth/register] Verification email provider rejected message", {
      status: response.status,
      providerError,
    });
  } else {
    let providerId = null;
    try {
      const payload = await response.clone().json();
      providerId = typeof payload.id === "string" ? payload.id : null;
    } catch {}
    console.log("[api/auth/register] Verification email accepted by provider", {
      status: response.status,
      providerId,
    });
  }
  return response.ok;
}

async function registerRequest({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) {
    return json({ error: "email_service_not_configured" }, 503);
  }
  const origin = getEmailOrigin(request, env);
  if (!origin) return json({ error: "email_origin_not_configured" }, 503);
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
  const invitationToken = typeof body.invitationToken === "string"
    ? body.invitationToken.trim()
    : "";

  if (!validEmail(email)) return json({ error: "invalid_email" }, 400);
  if (!fullName || fullName.length > 100) return json({ error: "invalid_name" }, 400);
  if (city.length > 80 || phone.length > 40) return json({ error: "invalid_profile" }, 400);
  if (password.length < 12 || password.length > 128) {
    return json({ error: "password_must_be_12_to_128_characters" }, 400);
  }

  let invitation = null;
  let invitedCompanyName = "";
  if (invitationToken) {
    if (invitationToken.length < 20 || invitationToken.length > 200) {
      return json({ error: "invitation_invalid_or_expired" }, 400);
    }
    const invitationHash = await sha256(invitationToken);
    invitation = await env.DB.prepare(
      `SELECT i.id, i.company_id, i.role, c.name AS company_name
         FROM invitations i
         JOIN companies c ON c.id = i.company_id
        WHERE i.token_hash = ? AND i.email = ?
          AND i.accepted_at IS NULL AND i.expires_at > unixepoch()
        LIMIT 1`
    ).bind(invitationHash, email).first();
    if (!invitation) return json({ error: "invitation_invalid_or_expired" }, 400);
    invitedCompanyName = invitation.company_name;
  } else if (!companyName || companyName.length > 120) {
    return json({ error: "invalid_company" }, 400);
  }

  // A partial configuration must never silently issue unrestricted access.
  let trial = null;
  if (!invitation && (env.SIGNUP_TRIAL_PLAN != null || env.SIGNUP_TRIAL_DAYS != null)) {
    const code = env.SIGNUP_TRIAL_PLAN;
    const days = env.SIGNUP_TRIAL_DAYS;
    if (typeof code !== "string" || !/^[a-z0-9][a-z0-9_-]{1,39}$/i.test(code) ||
        typeof days !== "string" || !/^[1-9]\d{0,2}$/.test(days) || Number(days) > 365) {
      return json({ error: "signup_trial_unavailable" }, 503);
    }
    const plan = await env.DB.prepare(
      `SELECT id FROM subscription_plans WHERE code = ? AND is_active = 1
        AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='activate_verified_signup_trial')`
    ).bind(code).first();
    if (!plan) return json({ error: "signup_trial_unavailable" }, 503);
    trial = { id: plan.id, code, days: Number(days) };
  }

  const userId = crypto.randomUUID();
  const companyId = crypto.randomUUID();
  const rawToken = randomToken();
  const tokenHash = await sha256(rawToken);
  const passwordHash = await hashPassword(password, configuredPasswordIterations(env));
  const expiresAt = Math.floor(Date.now() / 1000) + 1800;

  try {
    const statements = [
      env.DB.prepare(
        "INSERT INTO users (id, email, password_hash, full_name) VALUES (?, ?, ?, ?)"
      ).bind(userId, email, passwordHash, fullName),
    ];

    if (invitation) {
      // Re-check the invitation inside the write batch. It may have been
      // cancelled or expired after the initial lookup but before registration.
      // Keep the new membership inactive until email verification succeeds.
      statements[0] = env.DB.prepare(
        `INSERT INTO users (id, email, password_hash, full_name)
         SELECT ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM invitations
             WHERE id = ? AND email = ? COLLATE NOCASE
               AND accepted_at IS NULL AND expires_at > unixepoch()
          )`
      ).bind(userId, email, passwordHash, fullName, invitation.id, email);
      statements.push(
        env.DB.prepare(
          `INSERT INTO company_memberships (company_id, user_id, role, is_active)
           SELECT i.company_id, ?, i.role, 0
             FROM invitations i
             JOIN users u ON u.id = ?
            WHERE i.id = ? AND i.email = ? COLLATE NOCASE
              AND i.accepted_at IS NULL AND i.expires_at > unixepoch()`
        ).bind(userId, userId, invitation.id, email),
        env.DB.prepare(
          `INSERT INTO email_verification_tokens (token_hash, user_id, expires_at, invitation_id)
           SELECT ?, u.id, ?, i.id
             FROM users u
             JOIN invitations i ON i.id = ?
            WHERE u.id = ? AND u.email = ? COLLATE NOCASE
              AND u.email_verified_at IS NULL
              AND i.email = ? COLLATE NOCASE
              AND i.accepted_at IS NULL AND i.expires_at > unixepoch()`
        ).bind(tokenHash, expiresAt, invitation.id, userId, email, email),
        env.DB.prepare(
          `DELETE FROM users
            WHERE id = ? AND email_verified_at IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM company_memberships
                 WHERE user_id = users.id AND is_active = 1
              )
              AND (
                NOT EXISTS (
                  SELECT 1 FROM company_memberships
                   WHERE user_id = users.id AND company_id = ? AND is_active = 0
                )
                OR NOT EXISTS (
                  SELECT 1 FROM email_verification_tokens
                   WHERE user_id = users.id AND invitation_id = ? AND used_at IS NULL
                )
              )`
        ).bind(userId, invitation.company_id, invitation.id)
      );
    } else {
      statements.push(
        env.DB.prepare(
          "INSERT INTO companies (id, name, city, phone) VALUES (?, ?, ?, ?)"
        ).bind(companyId, companyName, city || null, phone || null),
        env.DB.prepare(
          "INSERT INTO company_memberships (company_id, user_id, role) VALUES (?, ?, 'owner')"
        ).bind(companyId, userId),
        env.DB.prepare(
          "INSERT INTO company_settings (company_id) VALUES (?)"
        ).bind(companyId)
      );
    }

    if (trial) {
      // A missing plan yields NULL and aborts the entire registration batch.
      statements.push(env.DB.prepare(
        `INSERT INTO pending_signup_trials (company_id,user_id,plan_id,days)
         VALUES (?, ?, (SELECT id FROM subscription_plans WHERE id=? AND code=? AND is_active=1), ?)`
      ).bind(companyId,userId,trial.id,trial.code,trial.days));
    }
    if (!invitation) {
      statements.push(
        env.DB.prepare(
          "INSERT INTO email_verification_tokens (token_hash, user_id, expires_at, invitation_id) VALUES (?, ?, ?, NULL)"
        ).bind(tokenHash, userId, expiresAt)
      );
    }
    const results = await env.DB.batch(statements);
    if (invitation && Number(results?.[0]?.meta?.changes || 0) !== 1) {
      const state = await env.DB.prepare(
        `SELECT
           EXISTS (
             SELECT 1 FROM invitations
              WHERE id = ? AND email = ? COLLATE NOCASE
                AND accepted_at IS NULL AND expires_at > unixepoch()
           ) AS invitation_valid,
           EXISTS (SELECT 1 FROM users WHERE email = ? COLLATE NOCASE) AS user_exists`
      ).bind(invitation.id, email, email).first();
      if (Number(state?.invitation_valid || 0) === 1 && Number(state?.user_exists || 0) === 1) {
        return json({ error: "account_already_exists" }, 409);
      }
      return json({ error: "invitation_invalid_or_expired" }, 400);
    }
    if (invitation && (
      Number(results?.[1]?.meta?.changes || 0) !== 1 ||
      Number(results?.[2]?.meta?.changes || 0) !== 1
    )) {
      return json({ error: "invitation_invalid_or_expired" }, 400);
    }
  } catch {
    // A real D1 UNIQUE constraint violation aborts the whole batch when an
    // invited email already belongs to an account. Classify that case after
    // rollback so the user is directed to sign in and accept the invitation.
    if (invitation) {
      try {
        const state = await env.DB.prepare(
          `SELECT
             EXISTS (
               SELECT 1 FROM invitations
                WHERE id = ? AND email = ? COLLATE NOCASE
                  AND accepted_at IS NULL AND expires_at > unixepoch()
             ) AS invitation_valid,
             EXISTS (SELECT 1 FROM users WHERE email = ? COLLATE NOCASE) AS user_exists`
        ).bind(invitation.id, email, email).first();
        if (Number(state?.invitation_valid || 0) === 1 && Number(state?.user_exists || 0) === 1) {
          return json({ error: "account_already_exists" }, 409);
        }
        if (Number(state?.invitation_valid || 0) !== 1) {
          return json({ error: "invitation_invalid_or_expired" }, 400);
        }
      } catch {
        // Preserve the generic safe response if the diagnostic read also fails.
      }
    }
    return json({ error: "registration_could_not_be_completed" }, 409);
  }

  let emailSent = false;
  try {
    emailSent = await sendVerification(
      env,
      email,
      invitation ? invitedCompanyName : companyName,
      rawToken,
      origin,
      Boolean(invitation)
    );
  } catch (error) {
    console.error("[api/auth/register] Verification email request failed", {
      name: error?.name || "Error",
      message: error?.message || String(error),
    });
    emailSent = false;
  }

  // A token whose delivery was rejected or failed must not remain usable.
  // The account stays recoverable through the explicit resend-verification flow.
  if (!emailSent) {
    try {
      await env.DB.prepare(
        "UPDATE email_verification_tokens SET used_at = unixepoch() WHERE token_hash = ? AND used_at IS NULL"
      ).bind(tokenHash).run();
    } catch (error) {
      console.error("[api/auth/register] Failed to invalidate undelivered verification token", {
        name: error?.name || "Error",
        message: error?.message || String(error),
      });
    }
  }

  return json({
    ok: true,
    verificationEmailSent: emailSent,
    message: (emailSent
      ? "Проверьте почту и подтвердите адрес, чтобы активировать аккаунт."
      : "Аккаунт создан. Не удалось отправить письмо; запросите повторную отправку подтверждения.") +
      (trial ? ` Пробный период начнётся после подтверждения почты и продлится ${trial.days} дн. Автоматических списаний нет.` : ""),
  }, 202);
}


// Keep unexpected runtime failures inside the API response so Preview diagnostics
// can inspect them without exposing internal details to the browser.
export async function onRequestPost(context) {
  try {
    return await registerRequest(context);
  } catch (error) {
    console.error("[api/auth/register] Unhandled registration error", {
      name: error?.name || "Error",
      message: error?.message || String(error),
      stack: error?.stack || null,
    });
    return json({ error: "internal_server_error" }, 500);
  }
}
