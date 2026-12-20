import { json, getSession } from "./_lib/auth.js";

const BILLING_ROLES = new Set(["owner", "administrator"]);

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const companyId = new URL(request.url).searchParams.get("companyId") || "";
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);

  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);

  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member) return json({ error: "forbidden" }, 403);
  if (!BILLING_ROLES.has(member.role)) return json({ error: "forbidden" }, 403);

  const subscription = await env.DB.prepare(
    `SELECT s.status, s.trial_started_at AS trialStartedAt,
            s.trial_ends_at AS trialEndsAt,
            s.current_period_started_at AS periodStartedAt,
            s.current_period_ends_at AS periodEndsAt,
            s.cancel_at_period_end AS cancelAtPeriodEnd,
            s.created_at AS createdAt,
            p.code AS planCode, p.display_name AS planName,
            p.price_monthly_rub AS priceMonthlyRub,
            p.price_yearly_rub AS priceYearlyRub,
            p.currency, p.max_active_seats AS maxActiveSeats,
            p.max_orders_per_period AS maxOrdersPerPeriod,
            p.features_json AS featuresJson
       FROM company_subscriptions s
       JOIN subscription_plans p ON p.id = s.plan_id
      WHERE s.company_id = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = s.company_id AND actor_m.user_id = ?
             AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator')
        )
      LIMIT 1`
  ).bind(companyId, user.id).first();

  const usage = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM company_memberships
         WHERE company_id = ? AND is_active = 1) AS activeSeats,
       (SELECT COUNT(*) FROM invitations
         WHERE company_id = ? AND accepted_at IS NULL AND expires_at > unixepoch()) AS pendingInvitations,
       (SELECT COUNT(*) FROM orders
         WHERE company_id = ? AND created_at >= COALESCE(?, ?, unixepoch())
           AND status != 'cancelled') AS ordersInPeriod
     WHERE EXISTS (
       SELECT 1 FROM company_memberships actor_m
        WHERE actor_m.company_id = ? AND actor_m.user_id = ?
          AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator')
     )`
  ).bind(companyId, companyId, companyId, subscription?.periodStartedAt ?? null, subscription?.trialStartedAt ?? null, companyId, user.id).first();

  let features = {};
  if (subscription?.featuresJson) {
    try {
      const parsed = JSON.parse(subscription.featuresJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) features = parsed;
    } catch {
      return json({ error: "subscription_configuration_invalid" }, 503);
    }
  }

  if (!subscription) {
    return json({
      subscription: null,
      legacy: true,
      usage: { activeSeats: Number(usage?.activeSeats || 0), pendingInvitations: Number(usage?.pendingInvitations || 0), seatsReserved: Number(usage?.activeSeats || 0) + Number(usage?.pendingInvitations || 0), ordersInPeriod: Number(usage?.ordersInPeriod || 0) },
    });
  }

  const { featuresJson, ...safeSubscription } = subscription;
  return json({
    subscription: { ...safeSubscription, features },
    legacy: false,
    usage: { activeSeats: Number(usage?.activeSeats || 0), pendingInvitations: Number(usage?.pendingInvitations || 0), seatsReserved: Number(usage?.activeSeats || 0) + Number(usage?.pendingInvitations || 0), ordersInPeriod: Number(usage?.ordersInPeriod || 0) },
  });
}
