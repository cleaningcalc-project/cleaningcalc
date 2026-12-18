import { json, sameOrigin, readJson, getSession, rateLimit } from "./_lib/auth.js";

const TYPES = new Set(["regular", "general", "after"]);
const EXTRA_KEYS = ["windows", "fridge", "oven", "balcony", "ironing", "supplies"];

async function membership(db, userId, companyId) {
  return await db.prepare(
    "SELECT role FROM company_memberships WHERE user_id = ? AND company_id = ? AND is_active = 1 LIMIT 1"
  ).bind(userId, companyId).first();
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId");
  if (!companyId) return json({ error: "company_id_required" }, 400);

  const member = await membership(env.DB, user.id, companyId);
  if (!member || !["owner", "administrator", "manager"].includes(member.role)) {
    return json({ error: "forbidden" }, 403);
  }

  const limit = Math.max(1, Math.min(100, Math.trunc(Number(url.searchParams.get("limit"))) || 50));
  const cursor = url.searchParams.get("cursor");
  const position = cursor === null ? null : /^(\d{1,12}):([a-zA-Z0-9_-]{1,128})$/.exec(cursor);
  if (cursor !== null && !position) return json({ error: "invalid_cursor" }, 400);
  const boundary = position ? "AND (x.created_at, x.id) < (?, ?)" : "";
  const args = position ? [Number(position[1]), position[2]] : [];
  const rows = await env.DB.prepare(
    `SELECT x.id, x.customer_id AS customerId, x.cleaning_type AS cleaningType, x.area, x.rooms, x.bathrooms,
            x.windows_count AS windowsCount, x.base_amount AS baseAmount,
            x.extras_amount AS extrasAmount, x.adjustment_amount AS adjustmentAmount,
            x.total_amount AS totalAmount, x.details_json AS details,
            x.created_at AS createdAt,
            COALESCE(x.client_name_snapshot, c.name, '') AS client,
            COALESCE(x.client_phone_snapshot, c.phone, '') AS phone,
            COALESCE(x.client_city_snapshot, c.city, '') AS city,
            (x.client_name_snapshot IS NOT NULL AND
             x.client_phone_snapshot IS NOT NULL AND
             x.client_city_snapshot IS NOT NULL) AS contactSnapshotAvailable
       FROM calculations x
       LEFT JOIN customers c ON c.company_id = x.company_id AND c.id = x.customer_id
      WHERE x.company_id = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = x.company_id AND actor_m.user_id = ?
             AND actor_m.is_active = 1
             AND actor_m.role IN ('owner', 'administrator', 'manager')
        )
      ${boundary}
      ORDER BY x.created_at DESC, x.id DESC
      LIMIT ?`
  ).bind(companyId, user.id, ...args, limit + 1).all();

  const results = rows.results || [];
  const calculations = results.slice(0, limit);
  if (results.length <= limit) return json({ calculations });
  const last = calculations[calculations.length - 1];
  return json({ calculations, nextCursor: `${last.createdAt}:${last.id}` });
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);

  let body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);

  const member = await membership(env.DB, user.id, companyId);
  if (!member || !["owner", "administrator", "manager"].includes(member.role)) {
    return json({ error: "forbidden" }, 403);
  }
  if (!(await rateLimit(env.DB, request, "calculations-write", 60, 900, `company:${companyId}:user:${user.id}`))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const repeat = body.repeatOrderId !== undefined;
  if (repeat) {
    if (typeof body.repeatOrderId !== "string" || !/^[\w-]{1,64}$/.test(body.repeatOrderId) ||
        !["preview","save"].includes(body.repeatAction)) return json({error:"invalid_repeat"},400);
    const previous = await env.DB.prepare(
      `SELECT x.cleaning_type AS type, x.area, x.rooms, x.bathrooms, x.windows_count AS windowsCount,
              x.details_json AS details, x.customer_id AS customerId
         FROM orders o JOIN calculations x ON x.company_id=o.company_id AND x.id=o.calculation_id
           AND x.customer_id=o.customer_id AND x.total_amount=o.price_amount
        WHERE o.company_id=? AND o.id=? AND o.status='completed'
          AND EXISTS (SELECT 1 FROM company_memberships m WHERE m.company_id=o.company_id
            AND m.user_id=? AND m.is_active=1 AND m.role IN ('owner','administrator','manager'))`
    ).bind(companyId,body.repeatOrderId,user.id).first();
    if (!previous || previous.customerId !== body.customerId) return json({error:"repeat_unavailable"},404);
    let extras;
    try {
      const items = JSON.parse(previous.details).extras;
      if (!Array.isArray(items)) throw Error();
      extras = {};
      for (const item of items) {
        if (!EXTRA_KEYS.includes(item.key) || extras[item.key] ||
            item.quantity !== (item.key === "windows" ? previous.windowsCount : 1)) throw Error();
        extras[item.key] = true;
      }
    } catch { return json({error:"invalid_saved_extras"},409); }
    body = {...previous,extras,repeatAction:body.repeatAction,expectedTotal:body.expectedTotal};
  }

  const type = String(body.type || "");
  const area = Number(body.area);
  const rooms = Number(body.rooms ?? 0);
  const bathrooms = Number(body.bathrooms ?? 0);
  const windowsCount = Number(body.windowsCount ?? 0);
  if (!TYPES.has(type) || !Number.isFinite(area) || area < 10 || area > 2000 ||
      !Number.isInteger(rooms) || rooms < 0 || rooms > 30 ||
      !Number.isInteger(bathrooms) || bathrooms < 0 || bathrooms > 10 ||
      !Number.isInteger(windowsCount) || windowsCount < 0 || windowsCount > 100) {
    return json({ error: "invalid_calculation_parameters" }, 400);
  }

  const settings = await env.DB.prepare(
    "SELECT rates_json, extras_json FROM company_settings WHERE company_id = ?"
  ).bind(companyId).first();
  if (!settings) return json({ error: "company_settings_not_found" }, 404);

  let rates;
  let prices;
  try {
    rates = JSON.parse(settings.rates_json);
    prices = JSON.parse(settings.extras_json);
  } catch {
    return json({ error: "invalid_company_settings" }, 500);
  }
  const rate = Number(rates[type]);
  if (!Number.isFinite(rate) || rate <= 0) return json({ error: "invalid_company_rate" }, 500);

  const requestedExtras = body.extras === undefined ? {} : body.extras;
  if (!requestedExtras || typeof requestedExtras !== "object" || Array.isArray(requestedExtras) ||
      Object.keys(requestedExtras).some((key) => !EXTRA_KEYS.includes(key)) ||
      Object.values(requestedExtras).some((value) => typeof value !== "boolean")) {
    return json({ error: "invalid_extras" }, 400);
  }
  if (requestedExtras.windows === true && windowsCount < 1) {
    return json({ error: "invalid_calculation_parameters" }, 400);
  }
  const items = [];
  let extrasAmount = 0;
  for (const key of EXTRA_KEYS) {
    const selected = requestedExtras[key] === true;
    if (!selected) continue;
    const unitPrice = Number(prices[key]);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      return json({ error: "invalid_company_extra_price" }, 500);
    }
    const quantity = key === "windows" ? windowsCount : 1;
    const amount = Math.round(unitPrice * quantity);
    extrasAmount += amount;
    items.push({ key, quantity, unitPrice, amount });
  }

  const baseAmount = Math.round(area * rate);
  const adjustmentAmount = Math.max(0, rooms - 2) * 250 + Math.max(0, bathrooms - 1) * 350;
  const totalAmount = baseAmount + extrasAmount + adjustmentAmount;
  if (repeat && body.repeatAction === "preview") {
    return json({preview:{baseAmount,extrasAmount,adjustmentAmount,totalAmount,extras:items}});
  }
  if (repeat && body.expectedTotal !== totalAmount) return json({error:"repeat_price_changed"},409);
  const calculationId = crypto.randomUUID();
  let client = String(body.client || "").trim().slice(0, 100);
  let phone = String(body.phone || "").trim().slice(0, 40);
  let city = String(body.city || "").trim().slice(0, 80);
  let customerId = null;
  const useExistingCustomer = body.customerId !== undefined && body.customerId !== null && body.customerId !== "";

  if (useExistingCustomer) {
    customerId = String(body.customerId);
    if (customerId.length > 64) return json({ error: "customer_not_found" }, 404);
    const customer = await env.DB.prepare(
      "SELECT id, name, phone, city FROM customers WHERE id = ? AND company_id = ? AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = customers.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager')) LIMIT 1"
    ).bind(customerId, companyId, user.id).first();
    if (!customer) return json({ error: "customer_not_found" }, 404);
    client = customer.name || "";
    phone = customer.phone || "";
    city = customer.city || "";
  } else if (client || phone) {
    // A city-only quote still keeps its immutable contact snapshot, but must not
    // create an incomplete customer record that cannot be edited in the directory.
    customerId = crypto.randomUUID();
  }

  const statements = [];
  const createsCustomer = Boolean(customerId && !useExistingCustomer);
  if (createsCustomer) {
    statements.push(env.DB.prepare(
      "INSERT INTO customers (id, company_id, name, phone, city, created_by) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = ? AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))"
    ).bind(customerId, companyId, client || null, phone || null, city || null, user.id, companyId, user.id));
  }
  const calculationInsert = createsCustomer
    ? `INSERT INTO calculations
        (id, company_id, created_by, customer_id, cleaning_type, area, rooms, bathrooms,
         windows_count, base_amount, extras_amount, adjustment_amount,
         total_amount, details_json, client_name_snapshot, client_phone_snapshot, client_city_snapshot)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE changes() = 1
          AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = ? AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))
          AND (? IS NULL OR EXISTS (SELECT 1 FROM customers linked_customer WHERE linked_customer.id = ? AND linked_customer.company_id = ?))`
    : `INSERT INTO calculations
        (id, company_id, created_by, customer_id, cleaning_type, area, rooms, bathrooms,
         windows_count, base_amount, extras_amount, adjustment_amount,
         total_amount, details_json, client_name_snapshot, client_phone_snapshot, client_city_snapshot)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = ? AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))
          AND (? IS NULL OR EXISTS (SELECT 1 FROM customers linked_customer WHERE linked_customer.id = ? AND linked_customer.company_id = ?))`;
  statements.push(env.DB.prepare(calculationInsert).bind(
    calculationId, companyId, user.id, customerId, type, area, rooms, bathrooms,
    windowsCount, baseAmount, extrasAmount, adjustmentAmount,
    totalAmount, JSON.stringify({ extras: items }), client, phone, city,
    companyId, user.id, customerId, customerId, companyId
  ));
  if (createsCustomer) {
    // If the calculation INSERT is a no-op, remove the customer inserted just
    // before it. D1 batch runs these statements transactionally and in order.
    statements.push(env.DB.prepare(
      `DELETE FROM customers
        WHERE id = ? AND company_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM calculations
             WHERE company_id = ? AND customer_id = ?
          )`
    ).bind(customerId, companyId, companyId, customerId));
  }
  const results = await env.DB.batch(statements);
  const writeIndexes = createsCustomer ? [0, 1] : [0];
  const writesConfirmed = Array.isArray(results) && results.length === statements.length &&
    writeIndexes.every(index => results[index]?.meta &&
      Number(results[index].meta.changes) === 1);
  const cleanupConfirmed = !createsCustomer ||
    (results[2]?.meta && Number(results[2].meta.changes) === 0);
  if (!writesConfirmed || !cleanupConfirmed) {
    return json({ error: "calculation_write_unconfirmed" }, 409);
  }

  return json({
    ok: true,
    calculation: {
      id: calculationId, customerId, type, area, rooms, bathrooms, windowsCount,
      baseAmount, extrasAmount, adjustmentAmount, totalAmount, extras: items,
      client, phone, city,
    },
  }, 201);
}
