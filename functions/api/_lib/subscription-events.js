const EVENT_TRANSITIONS = Object.freeze({
  "subscription.activated": "active",
  "subscription.renewed": "active",
  "subscription.payment_failed": "past_due",
  "subscription.canceled": "canceled",
  "subscription.expired": "expired",
});

const isInteger = value => Number.isSafeInteger(value) && value >= 0;
const isHexDigest = value => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);

/**
 * Apply a normalized event only after the provider adapter has verified the
 * raw webhook signature and validated the provider payload. Company ownership
 * is resolved from the stored provider subscription ID, never from webhook data.
 */
export async function applyVerifiedSubscriptionEvent(db, event) {
  if (!db) return { ok: false, error: "database_unavailable" };
  if (!event || typeof event !== "object" ||
      typeof event.provider !== "string" || !/^[a-z0-9_-]{2,40}$/i.test(event.provider) ||
      typeof event.providerEventId !== "string" ||
      !/^[!-~]{1,200}$/.test(event.providerEventId) ||
      typeof event.providerSubscriptionId !== "string" ||
      event.providerSubscriptionId.length < 1 || event.providerSubscriptionId.length > 200 ||
      !isInteger(event.occurredAt) || !isHexDigest(event.payloadHash) ||
      typeof event.type !== "string" || event.type.length > 100) {
    return { ok: false, error: "invalid_event" };
  }

  const transition = EVENT_TRANSITIONS[event.type];
  const periodEvent = event.type === "subscription.activated" || event.type === "subscription.renewed";
  if (transition && periodEvent &&
      (!isInteger(event.periodStartedAt) || !isInteger(event.periodEndsAt) ||
       event.periodEndsAt <= event.periodStartedAt)) {
    return { ok: false, error: "invalid_billing_period" };
  }
  if (event.cancelAtPeriodEnd !== undefined && typeof event.cancelAtPeriodEnd !== "boolean") {
    return { ok: false, error: "invalid_cancellation_flag" };
  }

  const subscription = await db.prepare(
    `SELECT company_id AS companyId, provider_event_at AS providerEventAt,
            last_provider_event_id AS lastProviderEventId
       FROM company_subscriptions
      WHERE provider = ? AND provider_subscription_id = ? LIMIT 1`
  ).bind(event.provider, event.providerSubscriptionId).first();
  if (!subscription) return { ok: false, error: "subscription_not_found" };

  const lastProviderEventAt = subscription.providerEventAt == null ? 0 : Number(subscription.providerEventAt);
  const lastProviderEventId = String(subscription.lastProviderEventId || "");
  const stale = event.occurredAt < lastProviderEventAt ||
    (event.occurredAt === lastProviderEventAt && event.providerEventId <= lastProviderEventId);
  const processingStatus = !transition || stale ? "ignored" : "received";
  const eventId = crypto.randomUUID();
  const statements = [
    db.prepare(
      `INSERT INTO subscription_events
         (id, provider, provider_event_id, company_id, event_type, payload_hash, processing_status)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider, provider_event_id) DO NOTHING`
    ).bind(eventId, event.provider, event.providerEventId, subscription.companyId,
      event.type, event.payloadHash.toLowerCase(), processingStatus),
  ];

  if (transition && !stale) {
    statements.push(db.prepare(
      `UPDATE company_subscriptions
          SET status = ?,
              provider_event_at = ?,
              last_provider_event_id = ?,
              current_period_started_at = CASE WHEN ? = 1 THEN ? ELSE current_period_started_at END,
              current_period_ends_at = CASE WHEN ? = 1 THEN ? ELSE current_period_ends_at END,
              cancel_at_period_end = CASE WHEN ? = 1 THEN ? ELSE cancel_at_period_end END,
              updated_at = unixepoch()
        WHERE company_id = ? AND provider = ? AND provider_subscription_id = ?
          AND (
            COALESCE(provider_event_at, 0) < ? OR
            (COALESCE(provider_event_at, 0) = ? AND COALESCE(last_provider_event_id, '') < ?)
          )
          AND EXISTS (
            SELECT 1 FROM subscription_events
             WHERE id = ? AND provider = ? AND provider_event_id = ? AND processing_status = 'received'
          )`
    ).bind(
      transition, event.occurredAt, event.providerEventId, periodEvent ? 1 : 0, event.periodStartedAt ?? null,
      periodEvent ? 1 : 0, event.periodEndsAt ?? null,
      event.cancelAtPeriodEnd === undefined ? 0 : 1,
      event.cancelAtPeriodEnd ? 1 : 0,
      subscription.companyId, event.provider, event.providerSubscriptionId,
      event.occurredAt, event.occurredAt, event.providerEventId, eventId, event.provider, event.providerEventId
    ));
    statements.push(db.prepare(
      `UPDATE subscription_events
          SET processing_status = CASE WHEN EXISTS (
                SELECT 1 FROM company_subscriptions
                 WHERE company_id = ? AND provider = ? AND provider_subscription_id = ?
                   AND provider_event_at = ? AND last_provider_event_id = ?
              ) THEN 'processed' ELSE 'ignored' END,
              processed_at = unixepoch()
        WHERE id = ? AND provider = ? AND provider_event_id = ? AND processing_status = 'received'`
    ).bind(subscription.companyId, event.provider, event.providerSubscriptionId,
      event.occurredAt, event.providerEventId, eventId, event.provider, event.providerEventId));
  } else {
    statements.push(db.prepare(
      `UPDATE subscription_events SET processing_status = 'ignored', processed_at = unixepoch()
        WHERE id = ? AND provider = ? AND provider_event_id = ? AND processing_status = 'received'`
    ).bind(eventId, event.provider, event.providerEventId));
  }

  const results = await db.batch(statements);
  const inserted = Number(results?.[0]?.meta?.changes || 0) === 1;
  if (!inserted) {
    // A provider event ID is immutable. A retry must match the original
    // normalized event type and payload digest; never silently acknowledge
    // reuse of the same ID for different signed content.
    const existing = await db.prepare(
      `SELECT company_id AS companyId, event_type AS eventType,
              payload_hash AS payloadHash
         FROM subscription_events
        WHERE provider = ? AND provider_event_id = ? LIMIT 1`
    ).bind(event.provider, event.providerEventId).first();
    if (!existing) return { ok: false, error: "event_record_unavailable" };
    const sameEvent = existing.companyId === subscription.companyId &&
      existing.eventType === event.type &&
      String(existing.payloadHash || "").toLowerCase() === event.payloadHash.toLowerCase();
    if (!sameEvent) return { ok: false, error: "event_id_conflict" };
    return { ok: true, duplicate: true, applied: false };
  }
  const applied = transition !== undefined && !stale &&
    Number(results?.[1]?.meta?.changes || 0) === 1;
  return { ok: true, duplicate: false, applied, ignored: !applied };
}
