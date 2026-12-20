import { json, sameOrigin, readJson, getSession } from "../_lib/auth.js";

const BILLING_ROLES = new Set(["owner", "administrator"]);
const INTERVALS = new Set(["monthly", "yearly"]);

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "invalid_json" }, 400);
  }

  const companyId = typeof body.companyId === "string" ? body.companyId : "";
  const planCode = typeof body.planCode === "string" ? body.planCode.trim() : "";
  const interval = body.interval;
  if (!companyId || companyId.length > 64 ||
      !/^[a-z0-9][a-z0-9_-]{1,39}$/i.test(planCode) ||
      !INTERVALS.has(interval)) {
    return json({ error: "invalid_quote_request" }, 400);
  }

  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member || !BILLING_ROLES.has(member.role)) return json({ error: "forbidden" }, 403);

  const plan = await env.DB.prepare(
    `SELECT code, display_name AS displayName,
            price_monthly_rub AS priceMonthlyRub,
            price_yearly_rub AS priceYearlyRub,
            currency, max_active_seats AS maxActiveSeats,
            max_orders_per_period AS maxOrdersPerPeriod,
            features_json AS featuresJson
       FROM subscription_plans
      WHERE code = ? AND is_active = 1 LIMIT 1`
  ).bind(planCode).first();
  if (!plan) return json({ error: "plan_unavailable" }, 404);

  const amount = interval === "monthly" ? plan.priceMonthlyRub : plan.priceYearlyRub;
  if (!Number.isSafeInteger(amount) || amount < 0 || plan.currency !== "RUB") {
    return json({ error: "plan_price_unavailable" }, 409);
  }

  let features = {};
  try {
    const parsed = JSON.parse(plan.featuresJson || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) features = parsed;
  } catch {
    return json({ error: "plan_configuration_invalid" }, 503);
  }

  // This is a server-priced preview only. It does not create a checkout,
  // reserve a price, start a subscription, or initiate a payment.
  return json({
    quote: {
      planCode: plan.code,
      planName: plan.displayName,
      interval,
      amountRub: amount,
      currency: plan.currency,
      maxActiveSeats: plan.maxActiveSeats,
      maxOrdersPerPeriod: plan.maxOrdersPerPeriod,
      features,
      informationalOnly: true,
    },
  });
}
