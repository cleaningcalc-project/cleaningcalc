import { json, sameOrigin, readJson, getSession, rateLimit } from "../_lib/auth.js";

const MANAGERS = new Set(["owner", "administrator", "manager"]);

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  const linkId = String(body.linkId || "");
  if (!companyId || companyId.length > 64 || !linkId || linkId.length > 64) {
    return json({ error: "invalid_quote_link" }, 400);
  }
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member || !MANAGERS.has(member.role)) return json({ error: "forbidden" }, 403);
  if (!(await rateLimit(env.DB, request, "quote-revoke", 30, 900, `company:${companyId}:user:${user.id}`))) {
    return json({ error: "too_many_requests" }, 429);
  }
  // Keep the permission check inside the mutation to avoid a deactivation race.
  const result = await env.DB.prepare(
    `UPDATE public_quote_links SET revoked_at = unixepoch()
      WHERE id = ? AND company_id = ? AND revoked_at IS NULL
        AND EXISTS (
          SELECT 1 FROM company_memberships m
           WHERE m.company_id = public_quote_links.company_id
             AND m.user_id = ? AND m.is_active = 1
             AND m.role IN ('owner', 'administrator', 'manager')
        )`
  ).bind(linkId, companyId, user.id).run();
  if (Number(result?.meta?.changes || 0) !== 1) return json({ error: "quote_link_not_found" }, 404);
  return json({ ok: true, revoked: true });
}
