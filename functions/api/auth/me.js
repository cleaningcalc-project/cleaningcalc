import { json, getSession } from "../_lib/auth.js";

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const user = await getSession(request, env.DB);
  if (!user) {
    const mode = env.OWNER_SIGNUP ?? "open";
    const result = { authenticated: false };
    if (mode !== "open") result.ownerSignup = mode === "invite" && env.NODE_RUNTIME === "1" ? "invite" : "closed";
    return json(result, 401);
  }

  const memberships = await env.DB.prepare(
    `SELECT c.id AS companyId, c.name AS companyName, m.role
       FROM company_memberships m
       JOIN companies c ON c.id = m.company_id
      WHERE m.user_id = ? AND m.is_active = 1
      ORDER BY c.name`
  ).bind(user.id).all();

  return json({
    authenticated: true,
    user: { id: user.id, email: user.email, fullName: user.full_name },
    companies: memberships.results || [],
  });
}
