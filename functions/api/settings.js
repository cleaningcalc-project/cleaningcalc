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
  const member = await membership(env.DB, user.id, companyId);
  if (!member || !["owner", "administrator", "manager"].includes(member.role)) {
    return json({ error: "forbidden" }, 403);
  }

  const row = await env.DB.prepare(
    `SELECT c.id, c.name, c.city, c.phone,
            s.rates_json AS rates, s.extras_json AS extras, s.valid_days AS validDays
       FROM companies c
       JOIN company_settings s ON s.company_id = c.id
      WHERE c.id = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = c.id AND actor_m.user_id = ?
             AND actor_m.is_active = 1
             AND actor_m.role IN ('owner', 'administrator', 'manager')
        )
      LIMIT 1`
  ).bind(companyId, user.id).first();

  if (!row) return json({ error: "company_not_found" }, 404);
  let rates;
  let extras;
  try {
    rates = JSON.parse(row.rates);
    extras = JSON.parse(row.extras);
  } catch {
    return json({ error: "invalid_company_settings" }, 500);
  }
  if (!rates || typeof rates !== "object" || Array.isArray(rates) ||
      !extras || typeof extras !== "object" || Array.isArray(extras)) {
    return json({ error: "invalid_company_settings" }, 500);
  }
  return json({
    company: { id: row.id, name: row.name, city: row.city, phone: row.phone },
    settings: { rates, extras, validDays: row.validDays },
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
  const company = body.company && typeof body.company === "object" ? body.company : {};
  const companyName = typeof company.name === "string" ? company.name.trim() : null;
  const companyCity = typeof company.city === "string" ? company.city.trim() : null;
  const companyPhone = typeof company.phone === "string" ? company.phone.trim() : null;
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

  if (companyName !== null && (!companyName || companyName.length > 120)) {
    return json({ error: "invalid_company_name" }, 400);
  }
  if ((companyCity !== null && companyCity.length > 80) ||
      (companyPhone !== null && companyPhone.length > 40)) {
    return json({ error: "invalid_company_profile" }, 400);
  }

  const statements = [
    env.DB.prepare(
      `UPDATE company_settings
          SET rates_json = ?, extras_json = ?, valid_days = ?, updated_at = unixepoch()
        WHERE company_id = ?
          AND EXISTS (
            SELECT 1 FROM company_memberships actor_m
             WHERE actor_m.company_id = company_settings.company_id
               AND actor_m.user_id = ? AND actor_m.is_active = 1
               AND actor_m.role IN ('owner', 'administrator')
          )`
    ).bind(JSON.stringify(cleanRates), JSON.stringify(cleanExtras), validDays, companyId, user.id),
  ];
  const hasCompanyCity = Object.prototype.hasOwnProperty.call(company, "city");
  const hasCompanyPhone = Object.prototype.hasOwnProperty.call(company, "phone");
  if (companyName !== null) {
    statements.push(env.DB.prepare(
      `UPDATE companies
          SET name = ?,
              city = CASE WHEN ? = 1 THEN ? ELSE city END,
              phone = CASE WHEN ? = 1 THEN ? ELSE phone END,
              updated_at = unixepoch()
        WHERE id = ?
          AND EXISTS (
            SELECT 1 FROM company_memberships actor_m
             WHERE actor_m.company_id = companies.id
               AND actor_m.user_id = ? AND actor_m.is_active = 1
               AND actor_m.role IN ('owner', 'administrator')
          )`
    ).bind(
      companyName,
      hasCompanyCity ? 1 : 0,
      companyCity || null,
      hasCompanyPhone ? 1 : 0,
      companyPhone || null,
      companyId,
      user.id
    ));
  } else if (hasCompanyCity || hasCompanyPhone) {
    // Profile-only edits must not be silently discarded just because the
    // company name was omitted from a partial update.
    statements.push(env.DB.prepare(
      `UPDATE companies
          SET city = CASE WHEN ? = 1 THEN ? ELSE city END,
              phone = CASE WHEN ? = 1 THEN ? ELSE phone END,
              updated_at = unixepoch()
        WHERE id = ?
          AND EXISTS (
            SELECT 1 FROM company_memberships actor_m
             WHERE actor_m.company_id = companies.id
               AND actor_m.user_id = ? AND actor_m.is_active = 1
               AND actor_m.role IN ('owner', 'administrator')
          )`
    ).bind(
      hasCompanyCity ? 1 : 0,
      companyCity || null,
      hasCompanyPhone ? 1 : 0,
      companyPhone || null,
      companyId,
      user.id
    ));
  }
  const results = await env.DB.batch(statements);
  if (!Array.isArray(results) || results.length !== statements.length ||
      results.some(result => Number(result?.meta?.changes) !== 1)) {
    return json({ error: "settings_update_conflict" }, 409);
  }

  return json({ ok: true, settings: { rates: cleanRates, extras: cleanExtras, validDays } });
}
