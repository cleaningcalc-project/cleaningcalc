import { createDataAccess } from "./data-access.js";

const SESSION_COOKIE = "ck_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
// Cloudflare Workers WebCrypto rejects PBKDF2 iteration counts above 100,000.
const PBKDF2_ITERATIONS = 100_000;
function toBase64Url(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function fromBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}
export async function sha256(value) {
  return toBase64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" }, key, 256);
  return "pbkdf2$" + PBKDF2_ITERATIONS + "$" + toBase64Url(salt) + "$" + toBase64Url(bits);
}
export async function verifyPassword(password, stored) {
  const [algorithm, iterationsText, saltText, expectedText] = String(stored || "").split("$");
  if (algorithm !== "pbkdf2" || !/^\d+$/.test(iterationsText || "") || !saltText || !expectedText) return false;
  const iterations = Number(iterationsText);
  // Reject hashes outside the supported Worker runtime range instead of triggering WebCrypto errors.
  if (iterations < 100_000 || iterations > 100_000) return false;
  try {
    const salt = fromBase64Url(saltText), expected = fromBase64Url(expectedText);
    if (salt.length !== 16 || expected.length !== 32) return false;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256));
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= bits[i] ^ expected[i];
    return diff === 0;
  } catch {
    return false;
  }
}
export function newSessionToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
export function sessionCookie(token, maxAge = SESSION_TTL_SECONDS) {
  return SESSION_COOKIE + "=" + token + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + maxAge;
}
export function clearSessionCookie() { return sessionCookie("", 0); }
function readCookie(request, name) {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
}
export async function getSession(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token || !env.DB) return null;
  const tokenHash = await sha256(token);
  const data=createDataAccess(env.DB);
  const row = await data.fetchOne(`
    SELECT s.id AS session_id, s.active_company_id,
           u.id AS user_id, u.email, u.full_name, u.phone,
           cm.company_id, cm.role, c.name AS company_name, cm.id AS membership_id
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    JOIN company_members cm ON cm.user_id = u.id AND cm.company_id=s.active_company_id AND cm.status = 'active'
    JOIN companies c ON c.id = cm.company_id AND c.status = 'active'
    WHERE s.token_hash = ? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND u.status = 'active'
    LIMIT 1
  `, [tokenHash]);
  if (!row) return null;
  await data.execute("UPDATE sessions SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", [row.session_id]);
  return row;
}
export async function enforceRateLimit(request, env, scope, maxAttempts) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = await sha256(scope + ":" + ip);
  const data=createDataAccess(env.DB);
  await data.execute(`
    INSERT INTO auth_rate_limits (rate_key, window_started_at, attempts) VALUES (?, unixepoch(), 1)
    ON CONFLICT(rate_key) DO UPDATE SET
      attempts = CASE WHEN window_started_at < unixepoch() - 900 THEN 1 ELSE attempts + 1 END,
      window_started_at = CASE WHEN window_started_at < unixepoch() - 900 THEN unixepoch() ELSE window_started_at END,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  `, [key]);
  const row = await data.fetchOne("SELECT attempts FROM auth_rate_limits WHERE rate_key = ?", [key]);
  return Number(row?.attempts || 0) <= maxAttempts;
}
