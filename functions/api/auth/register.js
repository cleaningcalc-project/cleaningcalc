import { json, readJson, requireSameOrigin, cleanText } from "../../_lib/http.js";
import { hashPassword, newSessionToken, sha256, sessionCookie, enforceRateLimit } from "../../_lib/auth.js";
const EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;
function makeSlug(name) {
  const base = name.toLowerCase().replace(/[^a-zа-яё0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 36) || "company";
  return base + "-" + crypto.randomUUID().slice(0, 8);
}
export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "Database is not configured" }, 503);
  if (!requireSameOrigin(request)) return json({ error: "Invalid request origin" }, 403);
  try {
    if (!await enforceRateLimit(request, env, "register", 5)) return json({ error: "Too many attempts. Try again later." }, 429);
    const body = await readJson(request);
    const email = cleanText(body.email, 254).toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";
    const fullName = cleanText(body.fullName, 100);
    const companyName = cleanText(body.companyName, 120);
    const phone = cleanText(body.phone, 40);
    if (!EMAIL_RE.test(email)) return json({ error: "Enter a valid email address" }, 400);
    if (password.length < 12 || password.length > 128) return json({ error: "Password must be 12–128 characters" }, 400);
    if (!fullName || !companyName) return json({ error: "Name and company name are required" }, 400);
    const userId = crypto.randomUUID(), companyId = crypto.randomUUID();
    const membershipId = crypto.randomUUID(), sessionId = crypto.randomUUID();
    const token = newSessionToken(), passwordHash = await hashPassword(password), tokenHash = await sha256(token);
    const slug = makeSlug(companyName);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id,email,password_hash,full_name,phone) VALUES (?,?,?,?,?)").bind(userId,email,passwordHash,fullName,phone || null),
      env.DB.prepare("INSERT INTO companies (id,name,slug,phone) VALUES (?,?,?,?)").bind(companyId,companyName,slug,phone || null),
      env.DB.prepare("INSERT INTO company_members (id,company_id,user_id,role) VALUES (?,?,?,'owner')").bind(membershipId,companyId,userId),
      env.DB.prepare("INSERT INTO sessions (id,user_id,active_company_id,token_hash,expires_at) VALUES (?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 days'))").bind(sessionId,userId,companyId,tokenHash),
      env.DB.prepare("INSERT INTO audit_logs (id,company_id,actor_user_id,action,entity_type,entity_id) VALUES (?,?,?,'company.created','company',?)").bind(crypto.randomUUID(),companyId,userId,companyId)
    ]);
    return json({ ok:true, user:{id:userId,email,fullName}, company:{id:companyId,name:companyName}, role:"owner" },201,{"set-cookie":sessionCookie(token)});
  } catch (error) {
    const message = String(error?.message || "");
    if (/UNIQUE constraint failed: users.email/i.test(message)) return json({ error:"An account with this email already exists" },409);
    if (message.includes("Request body") || message.includes("Invalid JSON")) return json({ error:message },400);
    console.error("Registration failed", { message });
    if (env.APP_ENV === "preview") return json({ error:"Registration failed: " + (message || "unknown database error") },500);
    return json({ error:"Registration failed" },500);
  }
}
