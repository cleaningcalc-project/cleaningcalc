// Server-side entitlements. Companies without a subscription row are temporarily
// grandfathered so the existing Preview workspace is not locked during rollout.
export async function checkOrderCreationEntitlement(db, companyId, now = Math.floor(Date.now() / 1000)) {
  const subscription = await db.prepare(
    `SELECT s.status, s.trial_started_at AS trialStartedAt,
            s.trial_ends_at AS trialEndsAt,
            s.current_period_started_at AS periodStartedAt,
            s.current_period_ends_at AS periodEndsAt,
            s.cancel_at_period_end AS cancelAtPeriodEnd,
            p.is_active AS planActive,
            p.max_orders_per_period AS maxOrdersPerPeriod
       FROM company_subscriptions s
       JOIN subscription_plans p ON p.id = s.plan_id
      WHERE s.company_id = ? LIMIT 1`
  ).bind(companyId).first();

  if (!subscription) return { allowed: true, grandfathered: true };
  if (Number(subscription.planActive) !== 1) return { allowed: false, reason: "plan_unavailable" };

  const periodEndsAt = subscription.periodEndsAt == null ? null : Number(subscription.periodEndsAt);
  const trialEndsAt = subscription.trialEndsAt == null ? null : Number(subscription.trialEndsAt);
  let periodStart = subscription.periodStartedAt == null ? null : Number(subscription.periodStartedAt);

  if (subscription.status === "trialing") {
    if (trialEndsAt === null || trialEndsAt <= now) return { allowed: false, reason: "subscription_expired" };
    periodStart = periodStart ?? (subscription.trialStartedAt == null ? now : Number(subscription.trialStartedAt));
  } else if (subscription.status === "active") {
    if (periodEndsAt !== null && periodEndsAt <= now) return { allowed: false, reason: "subscription_expired" };
    periodStart = periodStart ?? now;
  } else if (subscription.status === "past_due" || subscription.status === "canceled") {
    // Preserve access only through the already-paid period. No extra grace period
    // is invented; commercial policy must explicitly define one.
    if (periodEndsAt === null || periodEndsAt <= now ||
        (subscription.status === "canceled" && Number(subscription.cancelAtPeriodEnd) !== 1)) {
      return { allowed: false, reason: "subscription_expired" };
    }
    periodStart = periodStart ?? now;
  } else {
    return { allowed: false, reason: "subscription_expired" };
  }

  if (subscription.maxOrdersPerPeriod !== null && subscription.maxOrdersPerPeriod !== undefined) {
    const limit = Number(subscription.maxOrdersPerPeriod);
    const count = await db.prepare(
      "SELECT COUNT(*) AS orderCount FROM orders WHERE company_id = ? AND created_at >= ? AND status != 'cancelled'"
    ).bind(companyId, periodStart).first();
    if (Number(count?.orderCount || 0) >= limit) {
      return { allowed: false, reason: "order_limit_reached", limit };
    }
  }

  return { allowed: true, grandfathered: false };
}
