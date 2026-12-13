import { json, rateLimit, sha256 } from "../_lib/auth.js";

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
