import { json, sameOrigin, readJson, getSession } from "./_lib/auth.js";

const RATE_KEYS = ["regular", "general", "after"];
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

  const companyId = new URL(request.url).searchParams.get("companyId");
  if (!companyId) return json({ error: "company_id_required" }, 400);
  if (!(await membership(env.DB, user.id, companyId))) return json({ error: "forbidden" }, 403);

  const row = await env.DB.prepare(
    `SELECT c.id, c.name, c.city, c.phone,
            s.rates_json AS rates, s.extras_json AS extras, s.valid_days AS validDays
       FROM companies c
       JOIN company_settings s ON s.company_id = c.id
      WHERE c.id = ? LIMIT 1`
  ).bind(companyId).first();

  if (!row) return json({ error: "company_not_found" }, 404);
  return json({
    company: { id: row.id, name: row.name, city: row.city, phone: row.phone },
    settings: {
      rates: JSON.parse(row.rates),
      extras: JSON.parse(row.extras),
      validDays: row.validDays,
    },
  });
}

export async function onRequestPut({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  if (!companyId) return json({ error: "company_id_required" }, 400);

  const member = await membership(env.DB, user.id, companyId);
  if (!member || !["owner", "administrator"].includes(member.role)) {
    return json({ error: "forbidden" }, 403);
  }

  const rates = body.rates;
  const extras = body.extras;
  const validDays = Number(body.validDays);
  if (!rates || !extras || !Number.isInteger(validDays) || validDays < 1 || validDays > 90) {
    return json({ error: "invalid_settings" }, 400);
  }

  const cleanRates = {};
  const cleanExtras = {};
  for (const key of RATE_KEYS) {
    const value = Number(rates[key]);
    if (!Number.isInteger(value) || value < 1 || value > 100000) {
      return json({ error: "invalid_rates" }, 400);
    }
    cleanRates[key] = value;
  }
  for (const key of EXTRA_KEYS) {
    const value = Number(extras[key]);
    if (!Number.isInteger(value) || value < 0 || value > 100000) {
      return json({ error: "invalid_extras" }, 400);
    }
    cleanExtras[key] = value;
  }

  await env.DB.prepare(
    `UPDATE company_settings
        SET rates_json = ?, extras_json = ?, valid_days = ?, updated_at = unixepoch()
      WHERE company_id = ?`
  ).bind(JSON.stringify(cleanRates), JSON.stringify(cleanExtras), validDays, companyId).run();

  return json({ ok: true, settings: { rates: cleanRates, extras: cleanExtras, validDays } });
}
