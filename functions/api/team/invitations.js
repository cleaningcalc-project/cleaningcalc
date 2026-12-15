import { json, sameOrigin, readJson, getSession, randomToken, sha256, rateLimit } from "../_lib/auth.js";
import { getEmailOrigin } from "../_lib/email.js";
import { checkSeatCreationEntitlement } from "../_lib/entitlements.js";

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  if (!(await rateLimit(env.DB, request, "team-invitations", 20, 3600)) ||
      !(await rateLimit(env.DB, request, "team-invitations-account", 20, 3600, user.email))) {
    return json({ error: "too_many_requests" }, 429);
  }
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) {
    return json({ error: "email_service_not_configured" }, 503);
  }
  const origin = getEmailOrigin(request, env);
  if (!origin) return json({ error: "email_origin_not_configured" }, 503);

  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  const email = String(body.email || "").trim().toLowerCase();
  const role = String(body.role || "");
  if (!companyId || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return json({ error: "invalid_invitation" }, 400);
  }
  if (!["administrator", "manager", "executor"].includes(role)) {
    return json({ error: "invalid_role" }, 400);
  }

  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member || !["owner", "administrator"].includes(member.role)) {
    return json({ error: "forbidden" }, 403);
  }
  // Granting administrator privileges is reserved for the company owner.
  if (role === "administrator" && member.role !== "owner") {
    return json({ error: "forbidden" }, 403);
  }

  const seatEntitlement = await checkSeatCreationEntitlement(env.DB, companyId);
  if (!seatEntitlement.allowed) {
    const status = seatEntitlement.reason === "seat_limit_reached" ? 409 : 403;
    return json({ error: seatEntitlement.reason, ...(seatEntitlement.limit === undefined ? {} : { limit: seatEntitlement.limit }) }, status);
  }

  const existing = await env.DB.prepare(
    `SELECT m.is_active FROM company_memberships m
       JOIN users u ON u.id = m.user_id
      WHERE m.company_id = ? AND u.email = ? COLLATE NOCASE LIMIT 1`
  ).bind(companyId, email).first();
  if (existing?.is_active) return json({ error: "already_a_member" }, 409);

  const pendingInvitation = await env.DB.prepare(
    `SELECT id FROM invitations
      WHERE company_id = ? AND email = ? COLLATE NOCASE
        AND accepted_at IS NULL AND expires_at > unixepoch()
      LIMIT 1`
  ).bind(companyId, email).first();
  if (pendingInvitation) return json({ error: "invitation_already_pending" }, 409);

  const company = await env.DB.prepare(
    "SELECT name FROM companies WHERE id = ? LIMIT 1"
  ).bind(companyId).first();
  if (!company) return json({ error: "company_not_found" }, 404);

  const id = crypto.randomUUID();
  const rawToken = randomToken();
  const tokenHash = await sha256(rawToken);
  const expiresAt = Math.floor(Date.now() / 1000) + 7 * 86400;

  try {
    // Keep the duplicate check and insert in one SQLite statement. The earlier
    // read improves the common response, while this guard closes concurrent-request races.
    const result = await env.DB.prepare(
      `INSERT INTO invitations
        (id, company_id, email, role, token_hash, invited_by, expires_at)
       SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM invitations
           WHERE company_id = ? AND email = ? COLLATE NOCASE
             AND accepted_at IS NULL AND expires_at > unixepoch()
        )
          AND (
            NOT EXISTS (SELECT 1 FROM company_subscriptions WHERE company_id = ?)
            OR EXISTS (
              SELECT 1
                FROM company_subscriptions s
                JOIN subscription_plans p ON p.id = s.plan_id
               WHERE s.company_id = ? AND p.is_active = 1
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
            NOT EXISTS (SELECT 1 FROM company_subscriptions WHERE company_id = ?)
            OR (SELECT p.max_active_seats FROM company_subscriptions s
                  JOIN subscription_plans p ON p.id = s.plan_id
                 WHERE s.company_id = ?) IS NULL
            OR (
              (SELECT COUNT(*) FROM company_memberships
                WHERE company_id = ? AND is_active = 1) +
              (SELECT COUNT(*) FROM invitations
                WHERE company_id = ? AND accepted_at IS NULL AND expires_at > unixepoch())
            ) < (SELECT p.max_active_seats FROM company_subscriptions s
                   JOIN subscription_plans p ON p.id = s.plan_id
                  WHERE s.company_id = ?)
          )
          AND EXISTS (
            SELECT 1 FROM company_memberships actor_m
             WHERE actor_m.company_id = ? AND actor_m.user_id = ?
               AND actor_m.is_active = 1
               AND actor_m.role IN ('owner', 'administrator')
               AND (? != 'administrator' OR actor_m.role = 'owner')
          )`
    ).bind(id, companyId, email, role, tokenHash, user.id, expiresAt, companyId, email, companyId, companyId, companyId, companyId, companyId, companyId, companyId, companyId, user.id, role).run();
    if (Number(result?.meta?.changes || 0) !== 1) {
      // The atomic INSERT can lose a race after the preliminary checks. Report
      // the actual current blocker instead of mislabeling every failure as a duplicate.
      const latestEntitlement = await checkSeatCreationEntitlement(env.DB, companyId);
      if (!latestEntitlement.allowed) {
        const status = latestEntitlement.reason === "seat_limit_reached" ? 409 : 403;
        return json({ error: latestEntitlement.reason,
          ...(latestEntitlement.limit === undefined ? {} : { limit: latestEntitlement.limit }) }, status);
      }
      const racedInvitation = await env.DB.prepare(
        `SELECT id FROM invitations
          WHERE company_id = ? AND email = ? COLLATE NOCASE
            AND accepted_at IS NULL AND expires_at > unixepoch()
          LIMIT 1`
      ).bind(companyId, email).first();
      if (racedInvitation) return json({ error: "invitation_already_pending" }, 409);
      return json({ error: "invitation_could_not_be_created" }, 409);
    }
  } catch {
    return json({ error: "invitation_could_not_be_created" }, 409);
  }

  const link = `${origin}/auth.html?invite=${encodeURIComponent(rawToken)}`;
  let sent = false;
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      // Do not leave an invitation request hanging on a slow mail provider.
      signal: AbortSignal.timeout(10000),
      headers: {
        "authorization": `Bearer ${env.RESEND_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: [email],
        subject: `Приглашение в компанию «${company.name}» — КлинингКальк`,
        html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172b27">
          <h2>Вас пригласили в КлинингКальк</h2>
          <p>Компания «${escapeHtml(company.name)}» приглашает вас присоединиться с ролью «${role}».</p>
          <p><a href="${link}">Принять приглашение и создать аккаунт</a></p>
          <p>Приглашение действует 7 дней.</p>
        </div>`,
      }),
    });
    sent = response.ok;
  } catch {
    sent = false;
  }

  if (!sent) {
    await env.DB.prepare("DELETE FROM invitations WHERE id = ?").bind(id).run();
    return json({ error: "invitation_email_failed" }, 502);
  }

  return json({ ok: true, expiresAt, message: "Приглашение отправлено." }, 201);
}
