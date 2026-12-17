import { json, rateLimit, sha256, sameOrigin, readJson } from "../_lib/auth.js";

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const token = new URL(request.url).searchParams.get("t") || "";
  // randomToken(32) emits exactly 43 base64url characters; reject malformed tokens before hashing or querying D1.
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return json({ error: "quote_not_found" }, 404);
  if (!(await rateLimit(env.DB, request, "public-quote-read", 60, 900))) {
    return json({ error: "too_many_requests" }, 429);
  }
  const tokenHash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT c.id, c.cleaning_type AS cleaningType, c.area, c.rooms, c.bathrooms,
            c.windows_count AS windowsCount, c.base_amount AS baseAmount,
            c.extras_amount AS extrasAmount, c.adjustment_amount AS adjustmentAmount,
            c.total_amount AS totalAmount, c.details_json AS details,
            c.created_at AS createdAt, c.client_name_snapshot AS clientName,
            c.client_city_snapshot AS clientCity,
            co.name AS companyName, co.city AS companyCity, co.phone AS companyPhone,
            q.expires_at AS expiresAt
       FROM public_quote_links q
       JOIN calculations c ON c.id = q.calculation_id AND c.company_id = q.company_id
       JOIN companies co ON co.id = q.company_id
      WHERE q.token_hash = ? AND q.revoked_at IS NULL AND q.expires_at > unixepoch()
      LIMIT 1`
  ).bind(tokenHash).first();
  if (!row) return json({ error: "quote_not_found" }, 404);
  let details = {};
  try { details = JSON.parse(row.details || "{}"); } catch { return json({ error: "quote_unavailable" }, 500); }
  return json({
    quote: {
      id: row.id, type: row.cleaningType, area: row.area, rooms: row.rooms,
      bathrooms: row.bathrooms, windowsCount: row.windowsCount,
      baseAmount: row.baseAmount, extrasAmount: row.extrasAmount,
      adjustmentAmount: row.adjustmentAmount, totalAmount: row.totalAmount,
      extras: Array.isArray(details.extras) ? details.extras : [],
      createdAt: row.createdAt, expiresAt: row.expiresAt,
    },
    company: { name: row.companyName, city: row.companyCity, phone: row.companyPhone },
    client: { name: row.clientName, city: row.clientCity },
  });
}

export async function onRequestPost({request,env}) {
  if (!sameOrigin(request)) return json({error:"invalid_origin"},403);
  if (!env.DB) return json({error:"service_unavailable"},503);
  const body = await readJson(request);
  if (typeof body?.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.token) ||
      !["interested","changes"].includes(body.decision)) return json({error:"invalid_response"},400);
  if (!await rateLimit(env.DB,request,"quote-response",30,900)) return json({error:"too_many_requests"},429);
  const hash = await sha256(body.token);
  // Only an active link may receive its first response. A retry never changes the decision.
  const saved = await env.DB.prepare(
    `INSERT INTO quote_responses(link_id,decision)
     SELECT id,? FROM public_quote_links
      WHERE token_hash=? AND revoked_at IS NULL AND expires_at>unixepoch()
     ON CONFLICT(link_id) DO NOTHING RETURNING decision`
  ).bind(body.decision,hash).first();
  if (saved) return json({ok:true});
  const prior = await env.DB.prepare(
    `SELECT r.decision FROM public_quote_links q JOIN quote_responses r ON r.link_id=q.id
      WHERE q.token_hash=? AND q.revoked_at IS NULL AND q.expires_at>unixepoch()`
  ).bind(hash).first();
  if (!prior) return json({error:"quote_not_found"},404);
  return prior.decision===body.decision ? json({ok:true}) : json({error:"already_answered"},409);
}
