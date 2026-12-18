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
    `SELECT event_type AS eventType,
            processing_status AS processingStatus,
            received_at AS receivedAt,
            processed_at AS processedAt
       FROM subscription_events
      WHERE company_id = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = subscription_events.company_id
             AND actor_m.user_id = ? AND actor_m.is_active = 1
             AND actor_m.role IN ('owner', 'administrator')
        )
      ORDER BY received_at DESC, id DESC
      LIMIT 50`
  ).bind(companyId, user.id).all();

  return json({ events: (result.results || []).map(event => ({
    eventType: event.eventType,
    processingStatus: event.processingStatus,
    receivedAt: event.receivedAt,
    processedAt: event.processedAt,
  })) });
}
