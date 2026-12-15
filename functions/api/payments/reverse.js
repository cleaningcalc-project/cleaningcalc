import { json, sameOrigin, readJson, getSession, rateLimit } from "../_lib/auth.js";

const MANAGERS = new Set(["owner", "administrator", "manager"]);
async function access(request, env, companyId) {
  const user = await getSession(request, env.DB);
  if (!user) return { response: json({ error: "unauthorized" }, 401) };
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member || !MANAGERS.has(member.role)) return { response: json({ error: "forbidden" }, 403) };
  return { user };
}
export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = typeof body.companyId === "string" ? body.companyId : "";
  const paymentId = typeof body.paymentId === "string" ? body.paymentId : "";
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!companyId || companyId.length > 64 || !paymentId || paymentId.length > 64 ||
      reason.length < 3 || reason.length > 500) return json({ error: "invalid_reversal" }, 400);
  const auth = await access(request, env, companyId);
  if (auth.response) return auth.response;
  if (!(await rateLimit(env.DB, request, "payments-write", 60, 900, `company:${companyId}:user:${auth.user.id}`))) {
    return json({ error: "too_many_requests" }, 429);
  }

  // The reversal row is immutable. A retry after a lost response must resolve
  // to the original reversal rather than appear as a failed second operation.
  const result = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO order_payment_reversals (id, company_id, payment_id, reversed_by, reason)
       SELECT ?, p.company_id, p.id, ?, ?
         FROM order_payments p
        WHERE p.id = ? AND p.company_id = ?
          AND EXISTS (
            SELECT 1 FROM company_memberships actor_m
             WHERE actor_m.company_id = p.company_id AND actor_m.user_id = ?
               AND actor_m.is_active = 1
               AND actor_m.role IN ('owner', 'administrator', 'manager')
          )
          AND NOT EXISTS (
            SELECT 1 FROM order_payment_reversals r
             WHERE r.company_id = p.company_id AND r.payment_id = p.id
          )`
    ).bind(crypto.randomUUID(), auth.user.id, reason, paymentId, companyId, companyId, auth.user.id),
    env.DB.prepare(
      `SELECT r.id, r.reversed_by AS reversedBy, r.reason
         FROM order_payment_reversals r
        WHERE r.company_id = ? AND r.payment_id = ?
          AND EXISTS (
            SELECT 1 FROM company_memberships actor_m
             WHERE actor_m.company_id = r.company_id AND actor_m.user_id = ?
               AND actor_m.is_active = 1
               AND actor_m.role IN ('owner', 'administrator', 'manager')
          )
        LIMIT 1`
    ).bind(companyId, paymentId, auth.user.id),
  ]);
  const changes = Number(result?.[0]?.meta?.changes);
  if (!Number.isInteger(changes) || changes < 0 || changes > 1) {
    return json({ error: "payment_reversal_write_unconfirmed" }, 409);
  }
  if (changes === 1) return json({ ok: true, replayed: false }, 201);

  const existing = result?.[1]?.results?.[0] || result?.[1]?.[0] || null;
  if (existing && existing.reversedBy === auth.user.id && existing.reason === reason) {
    return json({ ok: true, replayed: true }, 200);
  }
  return json({ error: "payment_not_found_or_already_reversed" }, 409);
}
