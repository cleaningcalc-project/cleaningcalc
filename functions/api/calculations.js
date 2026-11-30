import { json, sameOrigin, readJson, getSession } from "./_lib/auth.js";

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

  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 50));
  const rows = await env.DB.prepare(
    `SELECT id, cleaning_type AS cleaningType, area, rooms, bathrooms,
            windows_count AS windowsCount, base_amount AS baseAmount,
            extras_amount AS extrasAmount, adjustment_amount AS adjustmentAmount,
            total_amount AS totalAmount, details_json AS details,
            created_at AS createdAt
       FROM calculations
      WHERE company_id = ?
      ORDER BY created_at DESC
      LIMIT ?`
  ).bind(companyId, limit).all();

  return json({ calculations: rows.results || [] });
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);

  const member = await membership(env.DB, user.id, companyId);
  if (!member || !["owner", "administrator", "manager"].includes(member.role)) {
    return json({ error: "forbidden" }, 403);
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

  const requestedExtras = body.extras && typeof body.extras === "object" ? body.extras : {};
  const items = [];
  let extrasAmount = 0;
  for (const key of EXTRA_KEYS) {
    const selected = key === "windows" ? windowsCount > 0 : requestedExtras[key] === true;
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
  const calculationId = crypto.randomUUID();

  await env.DB.prepare(
    `INSERT INTO calculations
      (id, company_id, created_by, cleaning_type, area, rooms, bathrooms,
       windows_count, base_amount, extras_amount, adjustment_amount,
       total_amount, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    calculationId, companyId, user.id, type, area, rooms, bathrooms,
    windowsCount, baseAmount, extrasAmount, adjustmentAmount,
    totalAmount, JSON.stringify({ extras: items })
  ).run();

  return json({
    ok: true,
    calculation: {
      id: calculationId, type, area, rooms, bathrooms, windowsCount,
      baseAmount, extrasAmount, adjustmentAmount, totalAmount, extras: items,
    },
  }, 201);
}
