import {sandbox} from "../_lib/test-checkout.js";
import { json, getSession } from "../_lib/auth.js";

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
  if (!member || !BILLING_ROLES.has(member.role)) return json({ error: "forbidden" }, 403);

  const result = await env.DB.prepare(
    `SELECT code, display_name AS displayName,
            price_monthly_rub AS priceMonthlyRub,
            price_yearly_rub AS priceYearlyRub,
            currency, max_active_seats AS maxActiveSeats,
            max_orders_per_period AS maxOrdersPerPeriod,
            features_json AS featuresJson
       FROM subscription_plans
      WHERE is_active = 1
      ORDER BY COALESCE(price_monthly_rub, 9223372036854775807), display_name COLLATE NOCASE`
  ).all();

  const plans = [];
  for (const row of result.results || []) {
    let features = {};
    try {
      const parsed = JSON.parse(row.featuresJson || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) features = parsed;
    } catch {
      return json({ error: "plan_configuration_invalid" }, 503);
    }
    const { featuresJson, ...safePlan } = row;
    plans.push({ ...safePlan, features });
  }
  return json({ plans, ...(member.role==="owner" && sandbox(env,companyId) ? {testCheckout:true} : {}) });
}
