import { json, readJson, requireSameOrigin, cleanText } from "../../_lib/http.js";
import { verifyPassword, newSessionToken, sha256, sessionCookie, enforceRateLimit } from "../../_lib/auth.js";
export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error:"Database is not configured" },503);
  if (!requireSameOrigin(request)) return json({ error:"Invalid request origin" },403);
  try {
    if (!await enforceRateLimit(request,env,"login",10)) return json({ error:"Too many attempts. Try again later." },429);
    const body = await readJson(request);
    const email = cleanText(body.email,254).toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";
    if (!email || !password) return json({ error:"Email and password are required" },400);
    const user = await env.DB.prepare("SELECT id,email,full_name,password_hash,status FROM users WHERE email = ? COLLATE NOCASE LIMIT 1").bind(email).first();
    const valid = user && user.status === "active" && await verifyPassword(password,user.password_hash);
    if (!valid) return json({ error:"Invalid email or password" },401);
    const membership = await env.DB.prepare(
      "SELECT cm.id,cm.company_id FROM company_members cm JOIN companies c ON c.id=cm.company_id WHERE cm.user_id=? AND cm.status='active' AND c.status='active' ORDER BY cm.created_at ASC LIMIT 1"
    ).bind(user.id).first();
    if (!membership) return json({ error:"This account has no active company access" },403);
    const token = newSessionToken(), tokenHash = await sha256(token);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO sessions (id,user_id,active_company_id,token_hash,expires_at) VALUES (?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 days'))").bind(crypto.randomUUID(),user.id,membership.company_id,tokenHash),
      env.DB.prepare("UPDATE users SET last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").bind(user.id)
    ]);
    return json({ok:true,user:{id:user.id,email:user.email,fullName:user.full_name}},200,{"set-cookie":sessionCookie(token)});
  } catch (error) {
    const message = String(error?.message || "");
    if (message.includes("Request body") || message.includes("Invalid JSON")) return json({error:message},400);
    return json({error:"Login failed"},500);
  }
}
