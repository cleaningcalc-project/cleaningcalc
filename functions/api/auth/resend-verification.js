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
  if (!(await rateLimit(env.DB, request, "resend-verification", 3, 3600))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const body = await readJson(request);
  const email = String(body?.email || "").trim().toLowerCase();
  if (!email || email.length > 254) return json({ error: "invalid_email" }, 400);
  if (!(await rateLimit(env.DB, request, "resend-verification-account", 3, 3600, email))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const user = await env.DB.prepare(
    "SELECT id, email FROM users WHERE email = ? AND email_verified_at IS NULL LIMIT 1"
  ).bind(email).first();

  if (user) {
    // Bind verification to the newest currently valid invitation for this
    // email. A prior invitation may have expired or been cancelled after the
    // account was created, while a different company has since invited the user.
    const invitation = await env.DB.prepare(
      `SELECT i.id, i.company_id, i.role FROM invitations i
        WHERE i.email = ? COLLATE NOCASE
          AND i.accepted_at IS NULL AND i.expires_at > unixepoch()
        ORDER BY i.created_at DESC LIMIT 1`
    ).bind(user.email).first();

    const inactiveInvitationMembership = !invitation
      ? await env.DB.prepare(
          "SELECT 1 AS pending FROM company_memberships WHERE user_id = ? AND is_active = 0 LIMIT 1"
        ).bind(user.id).first()
      : null;

    // Never issue an owner-style verification token for an invited account
    // whose invitations have all expired or been cancelled. If a new valid
    // invitation exists, attach its inactive membership atomically first.
    if (invitation || !inactiveInvitationMembership) {
      const rawToken = randomToken();
      const tokenHash = await sha256(rawToken);
      const expiresAt = Math.floor(Date.now() / 1000) + 1800;

      if (invitation) {
        const results = await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO company_memberships (company_id, user_id, role, is_active)
             SELECT i.company_id, u.id, i.role, 0
               FROM invitations i
               JOIN users u ON u.id = ?
              WHERE i.id = ? AND i.email = u.email COLLATE NOCASE
                AND i.accepted_at IS NULL AND i.expires_at > unixepoch()
                AND u.email_verified_at IS NULL
             ON CONFLICT(company_id, user_id) DO UPDATE SET role = excluded.role
               WHERE company_memberships.is_active = 0`
          ).bind(user.id, invitation.id),
          env.DB.prepare(
            "UPDATE email_verification_tokens SET used_at = unixepoch() WHERE user_id = ? AND used_at IS NULL"
          ).bind(user.id),
          env.DB.prepare(
            `INSERT INTO email_verification_tokens (token_hash, user_id, expires_at, invitation_id)
             SELECT ?, u.id, ?, i.id
               FROM users u
               JOIN invitations i ON i.id = ?
               JOIN company_memberships m
                 ON m.company_id = i.company_id AND m.user_id = u.id AND m.is_active = 0
              WHERE u.id = ? AND u.email = i.email COLLATE NOCASE
                AND u.email_verified_at IS NULL
                AND i.accepted_at IS NULL AND i.expires_at > unixepoch()`
          ).bind(tokenHash, expiresAt, invitation.id, user.id),
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1 ||
            Number(results?.[2]?.meta?.changes || 0) !== 1) {
          return json({
            ok: true,
            message: "Если для этого адреса ожидается подтверждение, письмо будет отправлено.",
          }, 202);
        }
      } else {
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE email_verification_tokens SET used_at = unixepoch() WHERE user_id = ? AND used_at IS NULL"
          ).bind(user.id),
          env.DB.prepare(
            "INSERT INTO email_verification_tokens (token_hash, user_id, expires_at, invitation_id) VALUES (?, ?, ?, NULL)"
          ).bind(tokenHash, user.id, expiresAt),
        ]);
      }

      const link = `${origin}/auth.html?verify_email=${encodeURIComponent(rawToken)}`;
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
            subject: "Подтвердите адрес электронной почты — КлинингКальк",
            html: `<p>Для подтверждения адреса электронной почты перейдите по ссылке:</p><p><a href="${link}">Подтвердить почту</a></p><p>Ссылка действует 30 минут.</p>`,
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
          console.error("[api/auth/resend-verification] Email provider rejected message", {
            status: response.status,
            providerError,
          });
          await env.DB.prepare(
            "UPDATE email_verification_tokens SET used_at = unixepoch() WHERE token_hash = ? AND used_at IS NULL"
          ).bind(tokenHash).run();
        } else {
          let providerId = null;
          try {
            const payload = await response.clone().json();
            providerId = typeof payload.id === "string" ? payload.id : null;
          } catch {}
          console.log("[api/auth/resend-verification] Email accepted by provider", {
            status: response.status,
            providerId,
          });
        }
      } catch (error) {
        console.error("[api/auth/resend-verification] Email request failed", {
          name: error?.name || "Error",
          message: error?.message || String(error),
        });
        // Invalidate a token whose email could not be sent; keep the response generic.
        await env.DB.prepare(
          "UPDATE email_verification_tokens SET used_at = unixepoch() WHERE token_hash = ? AND used_at IS NULL"
        ).bind(tokenHash).run();
      }
    }
  }

  return json({
    ok: true,
    message: "Если для этого адреса ожидается подтверждение, письмо будет отправлено.",
  }, 202);
}
