import { json, sameOrigin, readJson, getSession, rateLimit } from "../_lib/auth.js";

const MANAGERS = new Set(["owner", "administrator", "manager"]);
async function access(request, env, companyId) {
  const user = await getSession(request, env.DB);
  if (!user) return { response: json({ error: "unauthorized" }, 401) };
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member || !MANAGERS.has(member.role)) return { response: json({ error: "forbidden" }, 403) };
  return { user, role: member.role };
}
export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = typeof body.companyId === "string" ? body.companyId : "";
  const paymentId = typeof body.paymentId === "string" ? body.paymentId : "";
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  if (!companyId || companyId.length > 64 || !paymentId || paymentId.length > 64 ||
      reason.length < 3 || reason.length > 500 ||
      idempotencyKey.length < 16 || idempotencyKey.length > 128) {
    return json({ error: "invalid_reversal" }, 400);
  }
  const auth = await access(request, env, companyId);
  if (auth.response) return auth.response;
  if (!(await rateLimit(env.DB, request, "payments-write", 60, 900, `company:${companyId}:user:${auth.user.id}`))) {
    return json({ error: "too_many_requests" }, 429);
  }
  const reversalId = crypto.randomUUID();
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO order_payment_reversals
         (id, company_id, payment_id, reversed_by, reason, idempotency_key)
       SELECT ?, p.company_id, p.id, ?, ?, ?
         FROM order_payments p
        WHERE p.id = ? AND p.company_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM order_payment_reversals r
             WHERE r.company_id = p.company_id AND r.payment_id = p.id
          )
          AND EXISTS (SELECT 1 FROM company_memberships actor_membership
                       WHERE actor_membership.company_id = p.company_id
                         AND actor_membership.user_id = ? AND actor_membership.is_active = 1
                         AND actor_membership.role = ?)`
    ).bind(reversalId, auth.user.id, reason, idempotencyKey, paymentId, companyId, auth.user.id, auth.role),
    env.DB.prepare(
      `SELECT id, payment_id AS paymentId, reversed_by AS reversedBy, reason
         FROM order_payment_reversals r
        WHERE r.company_id = ? AND r.idempotency_key = ?
          AND EXISTS (SELECT 1 FROM company_memberships actor_membership
                       WHERE actor_membership.company_id = r.company_id
                         AND actor_membership.user_id = ? AND actor_membership.is_active = 1
                         AND actor_membership.role = ?) LIMIT 1`
    ).bind(companyId, idempotencyKey, auth.user.id, auth.role),
  ]);
  const reversal = results?.[1]?.results?.[0] || results?.[1]?.[0] || null;
  const changes = results?.[0]?.meta?.changes;
  if (changes !== 0 && changes !== 1) return json({ error: "reversal_write_unconfirmed" }, 409);
  const inserted = changes === 1;
  if (inserted && !reversal) return json({ error: "reversal_write_unconfirmed" }, 409);
  if (reversal) {
    const sameRequest = reversal.paymentId === paymentId &&
      reversal.reversedBy === auth.user.id && reversal.reason === reason;
    if (!sameRequest) return json({ error: "idempotency_key_conflict" }, 409);
    return json({ ok: true, reversal: { id: reversal.id, paymentId }, replayed: !inserted }, inserted ? 201 : 200);
  }
  return json({ error: "payment_not_found_or_already_reversed" }, 409);
}
