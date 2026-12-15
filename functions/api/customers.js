import { json, sameOrigin, readJson, getSession, rateLimit } from "./_lib/auth.js";

const MAX_NAME = 100;
const MAX_PHONE = 40;
const MAX_CITY = 80;

async function getMembership(db, userId, companyId) {
  return db.prepare(
    "SELECT role FROM company_memberships WHERE user_id = ? AND company_id = ? AND is_active = 1 LIMIT 1"
  ).bind(userId, companyId).first();
}

function cleanField(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim();
  return cleaned || null;
}

function validProfile(name, phone, city) {
  return name !== undefined && phone !== undefined && city !== undefined &&
    Boolean(name || phone) &&
    (name === null || name.length <= MAX_NAME) &&
    (phone === null || phone.length <= MAX_PHONE) &&
    (city === null || city.length <= MAX_CITY);
}

async function authorize(request, env, companyId) {
  const user = await getSession(request, env.DB);
  if (!user) return { response: json({ error: "unauthorized" }, 401) };
  const member = await getMembership(env.DB, user.id, companyId);
  if (!member || !["owner", "administrator", "manager"].includes(member.role)) {
    return { response: json({ error: "forbidden" }, 403) };
  }
  return { user, member };
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId") || "";
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);
  const access = await authorize(request, env, companyId);
  if (access.response) return access.response;

  // Order entry needs just one address, independent of list filters and pagination.
  if (url.searchParams.has("addressFor")) {
    const id = url.searchParams.get("addressFor");
    if (!id || id.length > 64) return json({ error: "customer_id_required" }, 400);
    const customer = await env.DB.prepare(
      `SELECT c.id, c.address FROM customers c
       WHERE c.company_id = ? AND c.id = ?
         AND EXISTS (SELECT 1 FROM company_memberships m
           WHERE m.company_id = c.company_id AND m.user_id = ? AND m.is_active = 1
             AND m.role IN ('owner', 'administrator', 'manager'))`
    ).bind(companyId, id, access.user.id).first();
    return customer ? json({ customer }) : json({ error: "customer_not_found" }, 404);
  }

  const query = String(url.searchParams.get("q") || "").trim().slice(0, 100);
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 50));
  const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  const result = await env.DB.prepare(
    `SELECT c.id, c.name, c.phone, c.city, c.address, c.notes, c.created_at AS createdAt,
            COUNT(x.id) AS calculationsCount,
            MAX(x.created_at) AS lastCalculationAt
       FROM customers c
       LEFT JOIN calculations x ON x.company_id = c.company_id AND x.customer_id = c.id
      WHERE c.company_id = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = c.company_id AND actor_m.user_id = ?
             AND actor_m.is_active = 1
             AND actor_m.role IN ('owner', 'administrator', 'manager')
        )
        AND (? = '' OR c.name LIKE ? ESCAPE '\\'
          OR c.phone LIKE ? ESCAPE '\\' OR c.city LIKE ? ESCAPE '\\')
      GROUP BY c.id, c.name, c.phone, c.city, c.address, c.notes, c.created_at
      ORDER BY COALESCE(MAX(x.created_at), c.created_at) DESC
      LIMIT ?`
  ).bind(companyId, access.user.id, query, pattern, pattern, pattern, limit).all();

  return json({ customers: result.results || [] });
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);
  const access = await authorize(request, env, companyId);
  if (access.response) return access.response;
  if (!(await rateLimit(env.DB, request, "customers-write", 60, 900, `company:${companyId}:user:${access.user.id}`))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const name = cleanField(body.name);
  const phone = cleanField(body.phone);
  const city = cleanField(body.city);
  const address = cleanField(body.address);
  const notes = cleanField(body.notes);
  if (address === undefined || notes === undefined || address?.length > 240 || notes?.length > 2000 ||
      !validProfile(name, phone, city)) return json({ error: "invalid_customer" }, 400);

  const id = crypto.randomUUID();
  const inserted = await env.DB.prepare(
    "INSERT INTO customers (id, company_id, name, phone, city, created_by, address, notes) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = ? AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))"
  ).bind(id, companyId, name, phone, city, access.user.id, address, notes, companyId, access.user.id).run();
  if (!inserted?.meta || Number(inserted.meta.changes) !== 1) {
    return json({ error: "customer_write_unconfirmed" }, 409);
  }

  return json({ ok: true, customer: { id, name, phone, city, address, notes } }, 201);
}

export async function onRequestPut({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  const customerId = String(body.customerId || "");
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);
  if (!customerId || customerId.length > 64) return json({ error: "customer_id_required" }, 400);
  const access = await authorize(request, env, companyId);
  if (access.response) return access.response;
  if (!(await rateLimit(env.DB, request, "customers-write", 60, 900, `company:${companyId}:user:${access.user.id}`))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const name = cleanField(body.name, MAX_NAME);
  const phone = cleanField(body.phone, MAX_PHONE);
  const city = cleanField(body.city, MAX_CITY);
  const address = cleanField(body.address);
  const notes = cleanField(body.notes);
  if (address === undefined || notes === undefined || address?.length > 240 || notes?.length > 2000 ||
      !validProfile(name, phone, city)) return json({ error: "invalid_customer" }, 400);

  const result = await env.DB.prepare(
    `UPDATE customers SET name = ?, phone = ?, city = ?,
            address = CASE WHEN ? THEN ? ELSE address END,
            notes = CASE WHEN ? THEN ? ELSE notes END
      WHERE id = ? AND company_id = ?
        AND EXISTS (SELECT 1 FROM company_memberships actor_m
          WHERE actor_m.company_id = customers.company_id AND actor_m.user_id = ?
            AND actor_m.is_active = 1
            AND actor_m.role IN ('owner', 'administrator', 'manager'))`
  ).bind(name, phone, city, Number(Object.hasOwn(body,"address")), address, Number(Object.hasOwn(body,"notes")), notes, customerId, companyId, access.user.id).run();
  if (Number(result?.meta?.changes || 0) !== 1) {
    return json({ error: "customer_not_found" }, 404);
  }

  return json({ ok: true, customer: { id: customerId, name, phone, city } });
}
