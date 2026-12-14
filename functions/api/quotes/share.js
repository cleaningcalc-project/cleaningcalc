import { json, sameOrigin, readJson, getSession, rateLimit, randomToken, sha256 } from "../_lib/auth.js";

const MANAGERS = new Set(["owner", "administrator", "manager"]);

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  const calculationId = String(body.calculationId || "");
  if (!companyId || companyId.length > 64 || !calculationId || calculationId.length > 64) {
    return json({ error: "invalid_quote" }, 400);
  }
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member || !MANAGERS.has(member.role)) return json({ error: "forbidden" }, 403);
  if (!(await rateLimit(env.DB, request, "quote-share", 30, 900, `company:${companyId}:user:${user.id}`))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const calculation = await env.DB.prepare(
    "SELECT id FROM calculations WHERE id = ? AND company_id = ? LIMIT 1"
  ).bind(calculationId, companyId).first();
  if (!calculation) return json({ error: "calculation_not_found" }, 404);

  const settings = await env.DB.prepare(
    "SELECT valid_days FROM company_settings WHERE company_id = ? LIMIT 1"
  ).bind(companyId).first();
  const validDays = Math.max(1, Math.min(90, Number(settings?.valid_days) || 7));
  const token = randomToken(32);
  const tokenHash = await sha256(token);
  const id = crypto.randomUUID();
  const expiresAt = Math.floor(Date.now() / 1000) + validDays * 86400;
  // Re-check the active manager membership in the INSERT itself. This closes the
  // race where an administrator revokes a member after the earlier authorization read.
  const inserted = await env.DB.prepare(
    `INSERT INTO public_quote_links (id, company_id, calculation_id, token_hash, expires_at, created_by)
     SELECT ?, c.company_id, c.id, ?, ?, ?
       FROM calculations c
       JOIN company_memberships m ON m.company_id = c.company_id
      WHERE c.id = ? AND c.company_id = ? AND m.user_id = ? AND m.is_active = 1
        AND m.role IN ('owner', 'administrator', 'manager')`
  ).bind(id, tokenHash, expiresAt, user.id, calculationId, companyId, user.id).run();
  if (Number(inserted?.meta?.changes || 0) !== 1) return json({ error: "forbidden" }, 403);

  const origin = new URL(request.url).origin;
  return json({ ok: true, id, url: `${origin}/quote.html?t=${encodeURIComponent(token)}`, expiresAt, validDays }, 201);
}
