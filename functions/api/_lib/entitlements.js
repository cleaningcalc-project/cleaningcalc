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
  // Keep the usage window identical to the atomic INSERT guard and subscription
  // usage endpoint: a missing billing-period start falls back to trial start.
  let periodStart = subscription.periodStartedAt == null ? null : Number(subscription.periodStartedAt);

  if (subscription.status === "trialing") {
    if (trialEndsAt === null || trialEndsAt <= now) return { allowed: false, reason: "subscription_expired" };
    periodStart = periodStart ?? (subscription.trialStartedAt == null ? now : Number(subscription.trialStartedAt));
  } else if (subscription.status === "active") {
    // Missing or malformed billing-period data must never grant indefinite paid access.
    if (periodEndsAt === null || !Number.isSafeInteger(periodEndsAt) || periodEndsAt <= now) {
      return { allowed: false, reason: "subscription_expired" };
    }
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

/**
 * Seats are reserved by active memberships and unexpired pending invitations.
 * This avoids sending invitations that cannot be accepted and prevents the
 * invitation workflow from silently overselling a paid seat allowance.
 */
export async function checkSeatCreationEntitlement(db, companyId, now = Math.floor(Date.now() / 1000)) {
  const subscription = await db.prepare(
    `SELECT s.status, s.trial_ends_at AS trialEndsAt,
            s.current_period_ends_at AS periodEndsAt,
            s.cancel_at_period_end AS cancelAtPeriodEnd,
            p.is_active AS planActive,
            p.max_active_seats AS maxActiveSeats
       FROM company_subscriptions s
       JOIN subscription_plans p ON p.id = s.plan_id
      WHERE s.company_id = ? LIMIT 1`
  ).bind(companyId).first();

  if (!subscription) return { allowed: true, grandfathered: true, seatsUsed: null, limit: null };
  if (Number(subscription.planActive) !== 1) return { allowed: false, reason: "plan_unavailable" };

  const trialEndsAt = subscription.trialEndsAt == null ? null : Number(subscription.trialEndsAt);
  const periodEndsAt = subscription.periodEndsAt == null ? null : Number(subscription.periodEndsAt);
  const usable = subscription.status === "trialing"
    ? trialEndsAt !== null && trialEndsAt > now
    : subscription.status === "active"
      ? periodEndsAt !== null && Number.isSafeInteger(periodEndsAt) && periodEndsAt > now
      : (subscription.status === "past_due" ||
         (subscription.status === "canceled" && Number(subscription.cancelAtPeriodEnd) === 1)) &&
        periodEndsAt !== null && periodEndsAt > now;
  if (!usable) return { allowed: false, reason: "subscription_expired" };

  if (subscription.maxActiveSeats === null || subscription.maxActiveSeats === undefined) {
    return { allowed: true, grandfathered: false, seatsUsed: null, limit: null };
  }
  const limit = Number(subscription.maxActiveSeats);
  const usage = await db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM company_memberships
         WHERE company_id = ? AND is_active = 1) +
       (SELECT COUNT(*) FROM invitations
         WHERE company_id = ? AND accepted_at IS NULL AND expires_at > ?) AS seatsUsed`
  ).bind(companyId, companyId, now).first();
  const seatsUsed = Number(usage?.seatsUsed || 0);
  return { allowed: seatsUsed < limit, reason: seatsUsed < limit ? undefined : "seat_limit_reached", seatsUsed, limit, grandfathered: false };
}

/**
 * An invitation already reserves one seat. During acceptance it may be
 * converted to an active membership even when the reservation fills the plan.
 */
export async function checkInvitationAcceptanceEntitlement(db, companyId, now = Math.floor(Date.now() / 1000)) {
  const subscription = await db.prepare(
    `SELECT s.status, s.trial_ends_at AS trialEndsAt,
            s.current_period_ends_at AS periodEndsAt,
            s.cancel_at_period_end AS cancelAtPeriodEnd,
            p.is_active AS planActive,
            p.max_active_seats AS maxActiveSeats
       FROM company_subscriptions s
       JOIN subscription_plans p ON p.id = s.plan_id
      WHERE s.company_id = ? LIMIT 1`
  ).bind(companyId).first();
  if (!subscription) return { allowed: true, grandfathered: true };
  if (Number(subscription.planActive) !== 1) return { allowed: false, reason: "plan_unavailable" };
  const trialEndsAt = subscription.trialEndsAt == null ? null : Number(subscription.trialEndsAt);
  const periodEndsAt = subscription.periodEndsAt == null ? null : Number(subscription.periodEndsAt);
  const usable = subscription.status === "trialing"
    ? trialEndsAt !== null && trialEndsAt > now
    : subscription.status === "active"
      ? periodEndsAt !== null && Number.isSafeInteger(periodEndsAt) && periodEndsAt > now
      : (subscription.status === "past_due" ||
         (subscription.status === "canceled" && Number(subscription.cancelAtPeriodEnd) === 1)) &&
        periodEndsAt !== null && periodEndsAt > now;
  if (!usable) return { allowed: false, reason: "subscription_expired" };
  if (subscription.maxActiveSeats === null || subscription.maxActiveSeats === undefined) return { allowed: true };
  const usage = await db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM company_memberships
         WHERE company_id = ? AND is_active = 1) +
       (SELECT COUNT(*) FROM invitations
         WHERE company_id = ? AND accepted_at IS NULL AND expires_at > ?) AS seatsUsed`
  ).bind(companyId, companyId, now).first();
  return Number(usage?.seatsUsed || 0) <= Number(subscription.maxActiveSeats)
    ? { allowed: true }
    : { allowed: false, reason: "seat_limit_reached", limit: Number(subscription.maxActiveSeats) };
}
